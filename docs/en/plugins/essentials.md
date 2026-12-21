# Rules to know when writing a plugin

This page collects the rules that every plugin author runs into: what you must declare, which tools the model can use, how to work with other plugins, who owns the data, and where the prompt and its translations are written. It is organized by question, so come back to it when you have one.

Before you read this page, finish [your first plugin](./first-plugin.md). That page walks you through a complete run. This page explains the rules to follow after that run works.

When functions are unnecessary, combine [prompts, datasets and UI](./prompt-only.md) in a declarative package without an entry or extraction. Code approval depends on current files; see [installation](../reference/plugin-installation.md#declarative-plugins).

For file references, follow [declaration files and resource paths](../reference/plugins.md#declaration-paths): root declarations and runtime-private files have explicit base directories.

## Where to read next

| What you want to do                                         | Read this page                             |
| ----------------------------------------------------------- | ------------------------------------------ |
| Write only configuration and prompts, with no code          | [Prompt-only plugins](./prompt-only.md)    |
| Let the model use tools you write, or write a function      | [Plugins with local code](./local-code.md) |
| Multiple runtimes, importable data, permissions, publishing | [Advanced](./advanced.md)                  |
| Write a good prompt                                         | [Prompt style](./prompt-style.md)          |
| Write tests for a plugin                                    | [Plugin testing](./testing.md)             |
| Add a panel to the interface                                | [Plugin UI](./ui.md)                       |

For all the fields, see the [plugin field reference](../reference/plugins.md).

## The minimal loop

Each time you change a plugin, follow three steps: generate (only once), validate, and run offline. A plugin with entry code adds one step before validation: sync its declarations, described in [where to declare what my code registers](#where-to-declare-what-my-code-registers).

For a plugin you write for yourself or for the community, put it in the user plugin directory. It needs no dependency install:

```bash
pnpm create-plugin my-plugin
pnpm validate:plugin ~/.covel/plugins/my-plugin
pnpm test:runtime -- my-plugin --pretty
```

For a built-in plugin that goes into the Covel repository, generate it under `plugins/`. It comes with a local tool and unit tests:

```bash
pnpm create-plugin my-plugin --with-tools
pnpm install
pnpm validate:plugin plugins/my-plugin
pnpm --filter @covel/plugin-my-plugin test
```

The tools scaffold's development dependencies use TypeScript 7.0.2 and Zod 4.6.7 or later compatible versions. The Zod minimum matches the host SDK to avoid recursive JSON type errors in TypeScript 7.1. The host still supplies Zod at runtime; publishing a plugin does not add a dependency installation step. Vitest is updated together with the workspace; see the [template manifest](../../../templates/plugin-with-tools/package.json) for its version range.

The generator does not ask questions. Its arguments decide what it generates:

| Argument           | What it does                                                                             |
| ------------------ | ---------------------------------------------------------------------------------------- |
| No argument        | One function runtime (`note`) and one agent runtime (`analyst`)                          |
| `-r name:type,...` | List the runtimes yourself. `type` is `function` or `agent`. If left out, it is `agent`. |
| `-t <dir>`         | Generate into the directory you give, not into `~/.covel/plugins`                        |
| `--with-tools`     | Generate under the repository's `plugins/`: one runtime, plus `tools/` and unit tests    |

A minimal plugin has only one file: `PLUGIN.md`. `README.md` is for maintainers and is optional; `package.json` is needed only when the plugin declares development dependencies or is a workspace member of the repository. Here is a complete `PLUGIN.md`. After each turn's story, it asks the model to add one observation:

```yaml
---
description: Adds a brief observation after narration.
requires: [narrative-engine@2]
runtime:
  schedule:
    stage: post-turn
  io:
    inputs:
      narrative:
        from: { contract: narrative-engine@2 }
        select: /narrativeOutput
---
Write one observation grounded in runtime-inputs.narrative.value.
```

Covel works out the fields left out or gives them their defaults: the plugin ID is the folder name; there is no `function` block, so it is an agent; this runtime runs on its own every turn, uses the model of the `plugin` role, and its output is not story text. Leave out fields that match the default; `pnpm validate:plugin` reminds you when you write one. The defaults and the fields Covel works out are in [plugin reference · Defaults](../reference/plugins.md#defaults).

The rules that are easiest to get wrong:

- The plugin ID is the folder name. When you write `id`, it must be the same as the folder name.
- Each directory under `runtimes/` needs `RUNTIME.md`; put shared code in `lib/` at the package root. Missing manifests are reported to the author while the other runtimes remain loadable; see the [plugin reference](../reference/plugins.md).
- With only one runtime, put it in the `runtime:` section of `PLUGIN.md`. With several, put each one in `runtimes/<name>/RUNTIME.md`. You cannot use both styles at once. If you do, validation reports `inline runtime and runtimes/ cannot coexist`.
- The version is written only as `version` in `PLUGIN.md`; `package.json` has no version. When a plugin has a `package.json`, it must say `"type": "module"`: a plugin package is ESM only, and validation and installation both refuse a package without that line. For a plugin without `package.json`, Covel still loads its `.js` files as ES modules.

Every `pnpm create-plugin` mode starts `PLUGIN.md` at version `0.1.0`. Change that one place when publishing a new version, then check with `pnpm validate:plugin <plugin-dir>`.

After validation passes, select the plugin on the getting-ready screen. Packages the host verifies as declarative from current files run directly; code packages ask for authorization. See the last step in [your first plugin](./first-plugin.md). For packaging and trial installs, see [package and try install](../ship/package.md).

## Where to declare what my code registers

Everything a plugin contributes is written in the `contributes` section of `PLUGIN.md`. The names you register in code must match the names written here. If you have one too many or one too few, the plugin fails to load.

The code is in the entry file. The entry file is `server/index.js` by default; put it there and you need no `entry`. When it is somewhere else, `PLUGIN.md` points to it with `entry`:

| What you call in the entry file        | What to write in `contributes` |
| -------------------------------------- | ------------------------------ |
| `covel.registerTool(...)`              | `tools`                        |
| `covel.registerRpc(name, ...)`         | `actions`                      |
| `covel.registerService(...)`           | `services`                     |
| `covel.provideExtension(...)`          | `extensions`                   |
| `covel.on(event, ...)`                 | `hooks`                        |
| `covel.registerFormValidator(name, …)` | `forms`                        |
| `covel.registerWires(...)`             | `wires`                        |

Action names must follow the [reserved-prefix rule](../reference/plugins.md#contributes-fields); `registerRpc` and request validation enforce the same check.

Three more items only need a declaration, with no code:

- `contributes.commands`: commands that the player uses in the input box. Each command points to a name in `actions`, so that name must also appear in `actions`.
- `contributes.prompt`: a fixed prompt fragment. See [prompt-only plugins](./prompt-only.md#add-a-fixed-reminder).
- `contributes.events`: events that the plugin emits.

In one session, only one plugin may declare a given event name. When two enabled plugins declare the same name, the later one is excluded from that session, with the reason `event-topic-conflict`. So give your event names your plugin's prefix:

```yaml
contributes:
  events:
    - topic: my-plugin.noted
      schema: ./schemas/noted.event.json
      description: Emitted after a note is saved.
```

### After changing the entry, sync the declarations

`PLUGIN.md` is the single source of truth: installation approval, the capability snapshot and approval-free trusted-source grants all read these declarations before any code runs, so they cannot be generated from code at load time. Syncing goes from code to manifest with your own command; do not hand-edit these seven lists:

```bash
pnpm plugin:extract <plugin directory>           # rewrite contributes from the entry's registrations
pnpm plugin:extract <plugin directory> --check   # write nothing; exit 1 on drift
```

Run it after every added or removed `registerTool`, `registerRpc`, `registerService`, `on`, `registerFormValidator`, `registerWires` or `provideExtension`, then validate and run offline. It writes `tools`, `actions`, `services`, `forms`, `wires`, `hooks` and `extensions`; for `extensions` it only adds and drops IDs and keeps the options (`order`, `slot`, ...) of entries that stay. Command metadata in `commands` and declaration-only fields such as `events` and `prompt` stay yours to maintain. See [Plugins with local code](./local-code.md#4-write-the-entry-file) for the details.

For bundled plugins, `pnpm check:manifests` inside `pnpm check` enforces this: it executes each bundled entry, compares the declarations, and prints the differences with the fix command. The load-time check in both directions remains the last gate, and its errors name the same fix command.

> [!NOTE]
> The validation command only reads files and does not run the entry file, so it cannot find "declared but never registered in code". The sync command and [offline runs](./testing.md) catch that error early; otherwise it appears only when the plugin loads.

## Which tools the model can use

When an agent submits output, follow its actual schema when omitting fields. See [completion conditions](../reference/plugins.md#agent-output-submission) for completion meanings and valid combinations; `preGameDone: false` does not mean “this is not setup.” See [Story output](../reference/plugins.md#story-output) for internal quotations and narration boundaries.

There are two lists, with different jobs:

| List                | Where it is written        | What it means                   |
| ------------------- | -------------------------- | ------------------------------- |
| `contributes.tools` | `PLUGIN.md`                | The tools this plugin registers |
| `agent.tools`       | The agent runtime's config | The tools this agent can call   |

`agent.tools` has four common groups: `builtin` holds the tools that Covel provides, `plugin` holds your own tools, `datasets` holds the read and write tools that Covel generates for the datasets you declare in `contributes.datasets` (for example `notes-get` and `notes-upsert`), and `services` imports services that other plugins offer to models as tools (see [imported service tools](../reference/tools.md#imported-service-tools)). `defer` also lives there; it controls which tools load late and is not a group of tools. For each field, see the [runtime field table](../reference/schema/runtime-manifest.md#agenttools).

```yaml
agent:
  tools:
    builtin: [get-character]
    plugin: [save-note]
    datasets: [notes]
```

Rules:

- The model can call only the tools listed here. A tool that is not listed is not visible to it.
- When the plugin has one runtime (written in `runtime:`) and does not write `agent.tools.plugin`, that runtime gets all the tools in `contributes.tools`. You do not need to list them again.
- When you write `plugin`, what you write is what counts. `plugin: []` means no tools of its own are given.
- In a plugin with several runtimes, each runtime lists the tools it uses. Keep internal helpers that no runtime calls out of the tool registry and `contributes.tools`.
- A tool name is unique only within its own plugin. One plugin cannot call another plugin's tool. Use a service instead. See [plugin extensions and communication](../reference/plugin-extensions.md).
- Dataset tools appear only in a runtime that writes `datasets`, and they write only the plugin's own datasets. A dataset name gives every tool the dataset offers; `{ dataset: notes, tools: [upsert] }` gives some of them. See [Dataset tools](../reference/tools.md#dataset-tools).

For the list of built-in tools, see the [tools reference](../reference/tools.md).

Every agent finishes with the host-generated `submit-output` tool. Use `completion.afterTools` for required business work before submission; see the [plugin reference](../reference/plugins.md#agent-output-submission).

When final output comes directly from a business tool, declare [`io.output.from`](../reference/plugins.md#agent-output-submission). After tool success, call `submit-output` alone with `{}`. Scripted models also submit `{}` without copying tool content or model-view wrappers.

While a story agent writes `submit-output`, the player by default sees a draft part by part as each part is finished. To make the player wait for the commit, declare `io.output.live: off`; to show the part being written as well, declare `text`. See [story drafts](../reference/plugins.md#story-drafts). A review whose result players must not read early, such as a spoiler guard, adds `holdsDrafts: true` to its `ReviewAgentOutput` declaration, as does a plugin that rewrites stories in `PostLLMResponse`, `PreToolUse` or `PostRuntime`; see [Holding story drafts](../reference/hooks.md#holds-drafts).

## How to use another plugin's results

Find a plugin by capability, not by name. A capability has a versioned name, such as `narrative-engine@2`. To read the output of "the plugin that writes the story" for this turn, write three things:

```yaml
requires: [narrative-engine@2]
runtime:
  io:
    inputs:
      narrative:
        from: { contract: narrative-engine@2 }
        select: /narrativeOutput
```

| This part                   | What it does                                                                                        |
| --------------------------- | --------------------------------------------------------------------------------------------------- |
| `requires`                  | When this plugin is enabled, Covel makes sure a plugin that provides this capability is enabled too |
| `io.inputs.<name>.from`     | Reads that plugin's result for this turn                                                            |
| `select`                    | Takes only part of the result                                                                       |
| `required` (default `true`) | When the upstream fails or does not exist, this runtime does not run; with `false` it runs anyway   |

In a prompt, the value read is `runtime-inputs.narrative.value`. In a function, it is `ctx.inputs.narrative.value`.

Write in `requires` only the capabilities the plugin cannot work without. An input with `required: false` needs no entry in `requires`: when a provider is present, the runtime reads its result, and when none is, it runs anyway. The other way round, a capability that your runtime publishes with `io.output.contract` is provided by the plugin on its own; it needs no entry in `provides`.

There are two more fields that control order only: `schedule.needs` requires the upstream to succeed, and `schedule.after` only requires the upstream to have finished. A required input (what an input is when `required` is left out) already includes the condition "upstream succeeded", so you do not need to write `needs` again.

> [!IMPORTANT]
> A reference across plugins may only use a capability name. Writing another plugin's runtime name (for example `other-plugin/some-runtime`) in `needs`, `after` or `io.inputs` makes the manifest fail to load. Runtimes inside the same plugin can refer to each other by runtime name.

One capability can have several providers. `cardinality: one` (the default) means "only one is needed", and `cardinality: all` means "all of them are needed". To make your plugin mutually exclusive with other plugins that provide a capability, write `conflicts` in `PLUGIN.md`. The story contract `narrative-engine@2` has one provider per session, so story plugins exclude each other without it.

Runtimes triggered by an event can also be ordered. Among the runtimes triggered by the same event, `needs` and `after` still apply, and runtimes without a dependency still run at the same time. A dependency does not trigger a runtime that no event matched. Runtimes that run in the background cannot be ordered this way. To pass work along, send a follow-up event, or read the output the other side has already saved.

When publishing output, declare its public schema in the root `contracts` and make guard skip output match it too. Existing data may be smaller than generated data, so keep generation size requirements in the tool rather than the public output; see [publishing an output contract](../reference/plugins.md#publishing-an-output-contract).

For the ways of communicating (results for the same turn, saved results, events, services and extension points), see [plugin extensions and communication](../reference/plugin-extensions.md).

## Some content must not be visible to the player early

A runtime that handles hidden plot or the answers to mysteries declares `io.concealed: true`:

```yaml
io:
  concealed: true
```

Once it is declared:

- Its prompts, model replies, tool arguments, tool results and output do not appear in debug records, live progress, or the execution history the player can see. Only the name, the status, the duration and the usage remain.
- When it fails, the player sees a fixed generic message. The real reason is written only to the server log.
- Its output text is not written to the conversation record, so other runtimes do not receive it through prompt history. Declared output contracts remain available to input bindings. Forms and interface blocks are still shown as usual.

`io.concealed: true` cannot be used together with `io.visibility: story`. Loading fails, because story runtime text is meant for the player to read anyway.

A story runtime also cannot hard-depend on another plugin: contract inputs must set `required: false` and `needs` cannot list a contract. See [Scope of dependencies and references](../reference/plugins.md#scope-of-dependencies-and-references).

To pass hidden content to another plugin, send it with an output capability. The receiving plugin stores it in its own hidden data namespace. For examples, see the [story-events plot runtime](../../../plugins/story-events/runtimes/plot/RUNTIME.md) and [world data · hidden data](../reference/world-data.md#hidden-data-visibility-hidden).

## Data ownership

### Where my data lives

Each plugin has its own area of data. It is read and written by "namespace + key". No other plugin can read it.

| Where                           | How to read it                                                          | What you get                                                |
| ------------------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------- |
| Function, guard, extension code | `ctx.pluginData.get(namespace, key)`                                    | The stored value itself. When there is none, `null`.        |
| Same as above                   | `ctx.pluginData.list(namespace)`                                        | A set of `{ key, value, createdAt, updatedAt }`             |
| Function, RPC                   | `ctx.store.getPluginData(namespace, key)` / `listPluginData(namespace)` | A row such as `{ key, value }`. When there is none, `null`. |
| An agent's prompt               | List the namespace in `io.selfData`                                     | The contents of that namespace are put into the prompt      |

There are two ways to write: in a function, call `ctx.pluginData.set(namespace, key, value)`, or have a tool submit a request saying "I want to write this" (a proposal). Both are saved together at the end of the turn. When a runtime fails, none of its writes are left behind. When the new value is computed from the old one (3 gold less, for example), submit a list of operations with `ctx.pluginData.update`; see [change data](./local-code.md#change-data).

When an agent also has write tools for the corresponding namespace, keys injected through `io.selfData` count as reads. A replacement calculated from stale injected values fails with `conflict` after a concurrent change, preserving the accompanying story; an explicit retry recomputes from current values. No extra read-tool call is needed. Keys outside the window still require explicit reads. See [`io.selfData`](../reference/plugins.md#ioselfdata).

Limits to remember:

- A value can be at most 256 KiB once it is converted to JSON. When it is larger, the write fails. The error states the plugin, the `namespace/key`, the actual size and the limit. The original value does not change, and nothing is cut short. A list that keeps growing must be split across several keys, or trimmed by your code.
- Namespaces starting with `_` are generally reserved for the kernel. A plugin’s own `_hidden.*` namespaces are the exception: its functions and local tools can write hidden data through normal proposals. See [Hidden data](../reference/world-data.md#hidden-data-visibility-hidden).
- To declare the shape of a namespace's records (JSON Schema, key, allowed operations), see [datasets](../reference/plugins.md#datasets-contributesdatasets).
- To let players submit a new kind of action (for example "whisper"), declare it in `contributes.actionKinds`; see [action kinds](../reference/plugins.md#action-kinds-contributesactionkinds).
- If two plugins need to share data, they must do it through a public capability. They cannot read each other's namespaces.

### Who owns characters

Characters, character field definitions and the lorebook are kept by Covel and shared by all plugins. Read them through `ctx.world`. To change them, submit a request. Do not copy characters into your own data namespace, and do not read another plugin's private data.

A session may have several `type: player` characters, and the session's seats decide which one the player is acting as right now. To find "the player's character", use the SDK helpers rather than `find(type === "player")`; see [Local code · Who the player is](./local-code.md#who-the-player-is).

### When you want the world author to supply this data

Declare `version`, `schema` and `accepts` for a data namespace in `contributes.data`. Then a world package can import content into it. Adding `authoring` lets world authors and authoring tools know how to write the content. For how to do this, see [advanced · data contracts and world import](./advanced.md#data-contracts-and-world-import) and the [world data reference](../reference/world-data.md).

A world independently requests the receiver with `plugins: [plugin:my-plugin]`, or requests a capability with `contract:my-capability@1`. A missing provider only reduces that content. See [plugin selection](../reference/world-data.md#plugin-selection-pluginpolicy) for pack selection and derived presentation.

To prevent locale overlays from altering enums, IDs, or condition operands, explicitly list translatable text paths with `authoring.translatablePaths` (dot, `[]`, and `**` syntax). Unlisted paths are denied by default; see [whitelist-only locale overlays](../reference/world-data.md#language-files-namelocaleext).

When a record references a dimension and compares its value, declare paths and candidate values with [`authoring.references` fields `within` and `values`](../reference/plugins.md), so world validation and import catch mistakes before writing records.

### When you want memory retrieval to find this data

Add `search: { text: <field name> }` to the namespace declaration. See [searchable data](../reference/plugins.md#searchable-data).

Memory itself is managed by the memory plugin. When a world needs custom memory blocks, import them through `memory.blocks@1`. See the [world data reference](../reference/world-data.md). There are no fields such as `memoryBlocks` or `summaryFocus` in the manifest.

## Prompts and localization

### Where the prompt is written

| Content                           | Where it is written                                                                             |
| --------------------------------- | ----------------------------------------------------------------------------------------------- |
| An agent's prompt                 | The body of the `PLUGIN.md` or `RUNTIME.md` it is in                                            |
| A fixed extra fragment            | `contributes.prompt` in `PLUGIN.md`                                                             |
| A fragment that differs each turn | Provided by code. See [plugin extensions and communication](../reference/plugin-extensions.md). |

A fragment in `contributes.prompt` belongs to the whole plugin. It cannot apply to only one runtime. A rule that applies to one runtime only is written in the body of that runtime.

For how to write a good body, see [prompt style](./prompt-style.md).

### Which language to write in

| Content                                             | Language and location                                                                          |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Names, descriptions and setting labels              | English, written in `PLUGIN.md` / `RUNTIME.md`                                                 |
| Their translations                                  | `locales/<language>.yaml`. You can add any language.                                           |
| Prompt body                                         | English, written in the body of `PLUGIN.md` / `RUNTIME.md`                                     |
| Simplified Chinese version of the prompt (optional) | `PLUGIN.zh.md` / `RUNTIME.zh.md`. It holds only the body and the `content` of fixed fragments. |

The key points:

- A game in Simplified Chinese reads `*.zh.md`. A game in any other language reads the English body. Apart from Chinese, no other prompt language files are needed or read.
- The model outputs in the language of this game. Covel adds an instruction to the start of each agent's prompt that says which language to output in, so do not write it again in the body.
- The Chinese version cannot change the IDs or positions of tools, dependencies, capabilities or fragments. It can only change the wording. Parts that are not written fall back to the English version.
- Text generated by code (for example, a message a tool returns to the model) uses `ctx.locale` to choose the language. Do not translate the manifest and forget the tool's return values.
- The agent prompts of plugins built into the repository must have a Chinese version. After you change any language, run `pnpm check:prompts`. When both languages are updated, run `pnpm prompts:lock`. A Chinese version is optional for community plugins.

For the full rules, see the [multilingual reference](../reference/i18n.md#2-localize-a-plugin) and [prompt structure](../reference/prompt-structure.md).

## Validation and discovery

### What validation checks

```bash
pnpm validate:plugin ~/.covel/plugins/my-plugin
```

The argument can be the plugin's folder, its `PLUGIN.md`, or a `RUNTIME.md`. All three forms check the whole plugin.

It only reads files. It does not run the entry file, the guards or the functions. It checks fields, stages, tool names, the files referred to, the capabilities that inputs refer to, and schemas. When there is an error, it says which field of which file it is in.

An input that reads "saved results" (`scope: committed`) gets the complete result, so you cannot write `select` for it. To take only part of it, read the result for the same turn (the default).

### How to see what a plugin declares

A running server provides three query APIs:

| API                               | Returns                                                                                |
| --------------------------------- | -------------------------------------------------------------------------------------- |
| `GET /api/plugins/:id`            | This plugin's capabilities, settings, runtimes, tools, interface and data declarations |
| `GET /api/framework/capabilities` | All the basic capabilities and query entry points that Covel provides                  |
| `GET /api/worlds/:id/plugin-plan` | Which plugins this world enables by default                                            |

### How to limit the Covel versions it works with

Write a range such as `covel: ">=0.0.45"` in `PLUGIN.md`. Covel outside the range refuses to install the plugin, and an installed plugin is not loaded. A standalone plugin made by `pnpm create-plugin` already has the version at generation time written as its lower bound. For the syntax, see [collections · version ranges](../ship/collections.md#version-ranges).

### How to let players know who made it

Write `version`, `author`, `license` and `homepage` in `PLUGIN.md`. The author name, a short note for players, and a few `https` links are shown on the getting-ready screen and in the installed list. Before a player opens a link, they see a warning about third-party links. For the fields and their limits, see [author information](../reference/plugins.md#author-information).

## What you can use in code

A plugin's code depends only on the public SDK `@covel/plugin-handlers-utils`. Do not import Covel's internal packages, database tables or front-end components.

> [!IMPORTANT]
> This SDK is not published to npm, and installing a plugin does not run `npm install`. Covel provides the SDK (including the `/dimensions` and `/prompts` subpaths) and `zod` to every plugin, so plugin code can `import` them directly, the same for built-in plugins and plugins in the user directory. If you need them while developing, list them under `devDependencies` in `package.json`: the installer rejects nonempty `dependencies`. Bundle any other library you use into the plugin.

Helpers you will often use:

| Need                                          | Use                                                                                                                  |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Dice rolls and other random numbers           | `ctx.random` (in a tool it is `context.random`; when generating IDs, pass it as the fourth argument of `shortId`)    |
| Get the current language of multilingual text | `resolveI18nText` / `resolveI18nDeep`                                                                                |
| Estimate the token count of a piece of text   | `estimateTokens`                                                                                                     |
| Sort your own text by relevance               | `rankTexts` / `searchTerms` / `searchExcerpt`. These do not call a model.                                            |
| Sort IDs, keys and timestamps                 | `compareText`                                                                                                        |
| Load your own prompt template                 | `createPromptLoader(root)` from `@covel/plugin-handlers-utils/prompts`; it reads only `<name>.md` and `<name>.zh.md` |
| Validate forms and character fields           | The form tools and character field validation in the SDK                                                             |

Two rules about repeatability:

- Use `ctx.random` for random numbers only. Do not use `Math.random` or `node:crypto`. Only then can a test server started with `COVEL_RANDOM_SEED` repeat the same results in the same session.
- Sort with `compareText`. Do not use `localeCompare` without a language argument. Its results change with the server's system language.

Do not give the model bookkeeping fields: session IDs, record UUIDs and timestamps. Covel already removes them from what it puts into prompts. For text you assemble yourself, use `modelFacingJson`. When you need to say "which turn", use the turn number.

Keep an entity together with references to it. See the [plugin reference](../reference/plugins.md) for the rules on self-repetition and references between records.

## When it does not work as expected

| Symptom                                                                         | Cause and fix                                                                                                                     |
| ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Validation reports `inline runtime and runtimes/ cannot coexist`                | `PLUGIN.md` has a `runtime:` section, and there is also a `runtimes/` folder. Keep only one.                                      |
| Validation reports `Invalid option` or `Invalid input` for a field              | The field's value or shape is wrong. Check the field path reported against the [plugin field reference](../reference/plugins.md). |
| Validation passes, but the plugin fails to load                                 | The names the entry file registers do not match `contributes`.                                                                    |
| The model does not call my tool                                                 | The tool is not listed in `agent.tools.plugin`. A plugin with several runtimes must list it.                                      |
| The plugin is excluded from the session, with the reason `event-topic-conflict` | An event name is the same as another plugin's. Add your own prefix to the event name.                                             |
| A write fails, with a message that the size limit was exceeded                  | A value is over 256 KiB. Split it into several keys.                                                                              |
| In a game in Chinese, changes to the prompt have no effect                      | You changed only the English body. A game in Chinese reads `*.zh.md`.                                                             |

An auxiliary plugin that repeatedly fails in one session because of its own exceptions, timeouts, invalid agent stops or rejected proposals is paused. Use “Resume” in the plugin list to reset and retry. Provider/model errors, cancellations, dependency cascades and version conflicts do not count; setup, story providers and dimension providers receive special protection. A deliberate Hook veto is not a Hook fault; throws and timeouts count against the Hook owner. A failed guard Hook stops only what it judged; a failed `TurnStart` handler of a plugin with runtimes but no story runtime makes the plugin sit a turn with a story out, so a hook that must stop the whole turn on its own errors should catch them and return `abort`; see [When a guard handler fails](../reference/hooks.md#auxiliary-hook-failures). A sub-agent’s own failures count against its provider; a paused provider returns `unavailable` to callers. See the [fault latch](../reference/protocol.md#plugin-fault-latch) for the full rules. State lives in memory and clears on restart.

## Next

- Write only configuration and prompts: [prompt-only plugins](./prompt-only.md)
- Write tools and functions: [plugins with local code](./local-code.md)
- Testing: [plugin testing](./testing.md)
- Share with others: [verify and distribute](../ship/index.md)

Use the current declared input and data shapes. A projected narrative input is a string, dice receipts carry a `checks` array, and `pluginData.get()` returns the stored value directly. See the [plugin contract](../reference/plugins.md#contract-version-policy) for version changes; do not add wrappers or fallbacks to retain development data.

### Letting the story continue

A top-level story implementing `narrative-engine@2` can return `yield: continue`. The host decides whether to run another round after committing the story; ordinary post-turn work runs each round too. Functions use `ctx.playerActions` and the input digest to distinguish system advancement from player input, with the logical turn unchanged. A sub-agent's yield does not control the host. See [stories requesting advancement](../reference/plugins.md#stories-requesting-advancement) for the full rules and optional imports.

Scripted agent success responses call `submit-output` alone. Keep business calls in earlier responses; a final submission correction must not repeat a successful write. CLI `llmObject` constructs a submission, while `llmContent` deliberately returns reply content for rejection tests. See the [completion contract](../reference/plugins.md#agent-output-submission).
