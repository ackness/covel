# Package boundaries: who needs to know which library

This page explains what each library under `packages/` is responsible for, and who uses it. Read it first if you want to add a cross-package dependency to the framework, or if you are not sure which package a piece of code belongs in. People who write plugins only need to read the first row of the first table.

Covel is a modular monolith: one repository, released together, with its code split into several packages. Most packages in `packages/` are only boundaries inside the workspace and are not published on their own. To judge why a library exists, look at two things: what it is responsible for, and who calls it.

> [!IMPORTANT]
> The only library packaged for independent plugin authors is `@covel/plugin-handlers-utils`. It produces `dist` and type declaration files, and inside the workspace it is also read from this `dist`.
>
> So when the build output is older than the source (for example, you pulled new commits but did not run `pnpm install` again), a plugin that imports a new name will fail to load.
>
> - The development server checks and rebuilds it every time its process starts (`scripts/ensure-plugin-sdk.mjs`).
> - Turbo finishes the SDK build before running its own lint and tests. SDK tests read their own `dist` declarations through `shared`, so dependency-only `^build` ordering is not enough.
> - Before you run the tests of a single package on their own, you still have to run `pnpm --filter @covel/plugin-handlers-utils build` by hand.

The other libraries are mainly combined inside the workspace by the applications and the framework. `pnpm test:docs:packages` groups documentation-reading test files by package, including SDK README checks for peer versions and exported subpaths and declarative example admission/trust checks, starting each package's test runner once. See [Commands](./commands.md#documentation-only-changes) for its scope.

`@covel/store/player-archive` exports the browser-safe player archive schema and projection. The server and BrowserVault share it without bundling database drivers into the browser or putting a full checkpoint into a download.

## Three usage paths

| User                                    | Entry points they should use                                                                                                                                                                                  | Implementation they do not need to touch                                                                                                                                                                                          |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Plugin author                           | The public SDK types and helper functions of `@covel/plugin-handlers-utils`; the `PluginAPI`, `toolkit`, and the restricted `FunctionStoreView` that are injected at runtime                                  | The internal entry points of `runtime`, `store`, `tools`, and `shared`. `tools` depends on the SDK and implements the host-side tool registration and execution. The author defines tools through the injected `toolkit.tool`.    |
| Application host (server, desktop, web) | Combines `plugin-loader`, `runtime`, `store`, `memory`, `approval`, `events`, `context`, and others by their roles. Picks the actual backend, and provides resources, the session lock, and the commit policy | The business logic of plugin authors. A return value from an execution does not persist anything by itself. The host must commit the execution plan.                                                                              |
| Framework internals and dev tools       | The `shared` domain contracts, and the internal modules of each package. `plugin-test-utils` is for plugin unit tests, and `test-runtime` runs runtime cases in isolation                                     | Do not treat the test runner as a full HTTP server. It shares the default tools and the static tool approval policy with the server, but the store, LLM, event catalog, and other resources are provided by the test environment. |

The SDK for plugin authors and the implementation for the host are kept apart:

- `plugin-handlers-utils` does not depend on any private workspace package.
- `shared` holds the DTOs and schemas that the framework's layers share.
- `tools` implements the tool protocol that the SDK describes.
- `plugin-loader` depends on the SDK and `zod`. Before it imports a plugin's entry, handlers or guards, it registers the plugin directory (`provideHostModules`); a module in that directory that imports either package gets the host's copy. Bundled and installed plugins take the same path, and a plugin does not ship these two packages.

For details, see the [plugin contract](../reference/plugins.md) and [tools](../reference/tools.md).

Web `build:e2e` is a separate Turbo task caching production preview output in `dist/web-e2e` for browser tests. It does not replace normal Web or desktop builds. Source, Vite configuration, root environment files and `VITE_*` participate in the content hash; preview ports affect only the startup proxy.

## What each package is actually responsible for

| Package                 | Who needs to know it                                                                    | Reason to keep this boundary                                                                                                                                                                                                                                                                                                                                                                                               |
| ----------------------- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plugin-handlers-utils` | Plugin authors, and host code that implements the author protocol                       | The only author SDK that can be packaged on its own. It owns `PluginAPI`, the handler and context, proposals, explicit tool results, and the contracts for helper functions.                                                                                                                                                                                                                                               |
| `shared`                | Framework packages and applications                                                     | The owner of the types shared by the Covel domain records, events, schemas, and cross-layer protocols. It is not a second SDK for plugin authors.                                                                                                                                                                                                                                                                          |
| `plugin-loader`         | The server, and development and test tools                                              | Discovers, validates, and loads plugin packages from the Node file system. It keeps a single implementation of the plugin directory and manifest protocol.                                                                                                                                                                                                                                                                 |
| `runtime`               | The server and `test-runtime`                                                           | Scheduling, execution, suspend and resume, effect commits, and the lifecycle together form the Covel kernel. The host connects to persistence through its execution and commit APIs.                                                                                                                                                                                                                                       |
| `tools`                 | The server, `runtime`, and `test-runtime`                                               | Host-side tool definition validation, registration, execution, and assembly of the built-in tools. It depends on the author SDK's tool result contract. The default built-in set is built by `createDefaultToolRegistry`.                                                                                                                                                                                                  |
| `approval`              | The server, `runtime`, and `test-runtime`                                               | Two different authorization mechanisms share one small package. `createDefaultToolApprovalPipeline` is the static allow/deny policy by tool source. `createRpcApprovalGate` is the interactive Plugin RPC authorization state, scoped to a session. The first does not save player approvals. For the second, the host handles the HTTP decision flow.                                                                     |
| `context`               | `runtime`, and the server's compaction and generation flows                             | Assembles the prompt, history, injected plugin data, and the token budget. The common entry is only the asynchronous `await buildContext(params)`, which decides on its own, based on its inputs, whether to read the store. Independent prompt directories are injected with `createPromptLoader(root)`.                                                                                                                  |
| `events`                | The server's subscription layer, `runtime`, and the plugin registration flow            | The Covel event bus, replay, optional persistence, and the transport interface. The internal RingBuffer is not part of the API for consumers.                                                                                                                                                                                                                                                                              |
| `store`                 | The server, `runtime`, `memory`, and browser sync                                       | The domain persistence contract and the Memory/SQLite/PostgreSQL backends (`/indexeddb` provides only the browser-side media cache). The root entry holds the contract, the factories, and operations that work across backends. Concrete backend factories are imported from `/memory`, `/sqlite`, `/postgres`, and `/indexeddb`. Browser sync and vector features have their own sub-entries.                            |
| `memory`                | Assembled by the server. `runtime` uses it through injected interfaces                  | Recall, archival, BM25 and vector retrieval, and incremental indexing. When no embedding model is configured, everything uses BM25. The ranking implementation comes from `rankTexts` in `plugin-handlers-utils`, and plugins use the same one. Each `createMemorySystem` instance owns its own set of background tasks, `pendingTaskCount()`, and `drain()`. After the host stops the producers, it drains that instance. |
| `ai-provider`           | The server's model configuration, the runtime gateway, and the `test-runtime` live mode | Centralized adapters for model selection, provider protocols, and media wires. Concrete providers do not enter the plugin author API.                                                                                                                                                                                                                                                                                      |
| `create`                | The server's world generation routes                                                    | World content generation and validation with an injectable LLM. Explicit `writeWorldPackage` exports files. Database consumers use the generated results directly.                                                                                                                                                                                                                                                         |
| `settings`              | The web settings panel and the persistence adapter                                      | The abstraction for registering, validating, subscribing to, and persisting settings. The host provides the actual IPC/HTTP transport.                                                                                                                                                                                                                                                                                     |
| `plugin-test-utils`     | Plugin unit and integration tests                                                       | A restricted context, mocks, and the entry point for tool integration tests that reuse the real execution and transaction commit. It does not start a full HTTP server.                                                                                                                                                                                                                                                    |
| `test-runtime`          | Plugin developers running runtime cases                                                 | A development CLI that calls the real runtime with an isolated store and a mock or live gateway. It reuses the default tool set and the static approval policy, but it does not cover HTTP routes, the production event catalog, or deployment locks.                                                                                                                                                                      |

The small packages `approval`, `context`, `events`, `create`, and `settings` each have clear users and their own responsibilities.

- Do not merge a package into `runtime` just because it is small or only used during development.
- Also do not add a package that only forwards calls just to look generic.

**Dependency direction.** `plugin-handlers-utils` is the root of the dependency graph, and it does not depend on any workspace package. `shared` sits directly above it. `@covel/server` composes all feature packages. The exact dependency edges are written in each package's `package.json`. `pnpm check:boundaries` checks the public entry points and the dependency direction. The `store` package declares the SQLite vector extension `sqlite-vec` directly; the root package does not duplicate it.

The narrow `@covel/shared/plugin-page` entry uses the direct `parse5` dependency to prepare URL pages: it injects the bridge and sets anonymous script CORS using parsed HTML locations, preserving the remaining source text. The server asset route still owns file reads and response headers; Web and the desktop shell need not load this parser.

Routine dependency updates use stable releases published at least seven days earlier. [`pnpm-workspace.yaml`](../../../pnpm-workspace.yaml) defines the waiting period, exact security release exceptions, `blockExoticSubdeps: true`, and the `catalog:` single source of truth for shared workspace dependencies (referenced with `"catalog:"` across workspace manifests and the tools scaffold, enforced by `scripts/tests/workspace-conventions.test.mjs`). Remaining package manifests and `mise.toml` define declared versions; `pnpm-lock.yaml` records resolved versions. Update the workspace and tools scaffold together, preserve consumer scopes on overrides, and verify compatibility with the [existing checks](./commands.md).

Security updates to the Fallow development dependency cover the analyzer, its type analysis package, and platform binaries together. When analyzing repository configuration, it must confine file reads and path probes to the project root. Exceptions for exact security versions do not relax the update policy for other dependencies.

The workspace uses stable TypeScript 7.0.2. Zod consumers, the author SDK peer dependency, and the tools scaffold share a minimum of 4.6.7, which fixes circular inference errors for recursive JSON types in TypeScript 7.1. JSON validation, optional fields, and readonly semantics are unchanged. Compatibility checks with nightly compilers and tsrs do not replace the stable compiler gate.

### The shared root entry is frozen

The root entry of `@covel/shared` (`packages/shared/src/index.ts`) no longer grows; it can only shrink. New modules, types and schemas go into domain-named subpath entries registered in `exports` of `packages/shared/package.json`. Existing names keep their root import; do not bulk-migrate imports, and move a package's imports only when it is being reworked for another reason.

Subpath names follow the root entry's existing sections: `protocol` (SSE events, API transport DTOs), `manifest` (plugin and runtime manifest schemas, scheduling IR), `world` (world schemas, world-data targets), `llm` (slots, model bindings, provider protocol, request tracing), `env` and `theme`, next to the existing `plugin-runtime` and others. Create a subpath entry when its first outside consumer arrives, because `pnpm check:boundaries` requires every exported entry to have a consumer outside the package. Do not re-export one module through `export *` from both the root and a subpath.

`scripts/check-package-boundaries.mjs` enforces the freeze (both `pnpm check` and `pnpm check:boundaries` run it). It reads every export name of the root entry from syntax, expands relative modules behind `export *`, and compares them with the committed list `packages/shared/root-exports.baseline.txt`.

- A name the root entry gained, including one added to a module it already re-exports with `export *`, fails the check and points to the subpath entries.
- A name the root entry lost also fails until `node scripts/shared-barrel-baseline.mjs --update` shrinks the list; that command refuses to write when a new name is present.
- Moving an export to a subpath entry or renaming it counts as one removed and one added name: put the new name in the subpath entry, then delete the old root export and update the list.

## Key boundaries when the host combines packages

The host is an application that assembles these packages and runs them: the server, the desktop app, and the web app.

### Two separate sites

- The official website `apps/site` is a separate static site. It does not depend on any workspace package, and it is not part of the Web or desktop build.
  Gameplay and world-creation examples use independent HTML components based on application layouts, without session state or runtime imports. Copy, image paths and the language registry are separately editable; examples follow the site language and theme. The carousel presents visual novel, tabletop campaign, interactive fiction and survival sandbox experiences: example combinations of plugins and world settings, not mutually exclusive engine modes. Language support is presented separately as a feature shared by all play styles. Each scene follows the world’s actual plugin selection through three moments with synchronized plugin highlights. Custom world panels belong to World Dimensions; sample outcomes do not execute plugins. The homepage foregrounds plugins and world packs, with distinct in-app generation and workspace Agent Skills paths and small community directory links. Browser examples let visitors roll dice, advance quests, inspect relationships and search a codex without executing plugins or persisting sessions. Sticky quick navigation links to each chapter. Files and installation notes share one download section; system detection only marks the recommended platform. Site tests read builtin packs, world `plugins` selections and actual data, and plugin and runtime manifests; those files are also declared as Turbo test cache inputs. See the [site README](../../../apps/site/README.md) for maintenance.
- The docs site `apps/docs` is also separate. It uses VitePress to build the pages of `docs/` into a static site, which is published under the `docs/` path of the official website. Independent Turbo tasks build both sites concurrently and cache them separately. Actual inputs, including documentation content and `SITE_BASE`, determine cache reuse; the publishing directory is assembled afterward.
- The showcase film `apps/showcase` is another independent publishing target and is not part of any build. It draws a deterministic, frame-rendered animation in code and produces the README GIF and feature stills (in English and Chinese) and the source of the site video; see the [showcase README](../../../apps/showcase/README.md) for its commands.
- Documentation diagrams use Mermaid 12 and require an ES2024 browser (Safari 17.4+). Mermaid belongs only to the documentation site and is not bundled into the Web or desktop app.
- The application's own `/` goes straight to the world list.

### Desktop shell

The desktop shell depends on Zod directly to validate the window state saved locally. The window position and size belong to the Electron host. They are not exposed as a shared domain schema.

Main reads shared helpers through `@covel/shared/locale`, `@covel/shared/provider-keys` and `@covel/shared/system-proxy-ipc`. These public entries bypass the shared barrel so theme CSS validation and its parser stay out of main. Shared still owns theme validation for server consumers.

The desktop shell's HTTP client for its sidecar depends directly on npm Undici, not Electron's built-in `fetch`. The outbound transport in `ai-provider` also explicitly depends on npm Undici; upgrading Node or Electron does not replace either dependency. The main-process ESM build provides a native `require` bridge so the bundled Undici can load Node built-in modules.

These shell dependencies are listed as development dependencies in `apps/desktop/package.json` because they are already bundled into main/preload; the installer does not carry another desktop `node_modules` tree. The server owns its complete runtime dependencies, including `tsx` / esbuild and the public SDK for community TypeScript plugins. See the [staging rules](./desktop-packaging.md#rules-for-the-staging-directory) for pruning boundaries.

The desktop backend always uses the installer's own Electron executable with RunAsNode in a separate child process. There is no standalone Node downloader, extra runtime, or mode-selection configuration. Players do not need to install Node. Startup, readiness, system proxy resolution, and shutdown retain their existing child-process IPC. See [desktop packaging](./desktop-packaging.md#backend-runtime) for build/startup verification and platform acceptance requirements, and [security](./security.md#runtime-and-http-client-updates) for embedded Node boundaries. `@electron/asar` is only a desktop development dependency for checking the packaged main file, not a player-runtime dependency.

### The deployment form is decided only in the host

At startup the server combines the deployment tier, the storage actually in use and the tokens into a host profile (`apps/server/src/host-profile.ts`; for the rules, see [Security boundaries](./security.md#host-profile)), and from then on asks only that. The core packages do not read these deployment variables:

- The local-network exemption of `ai-provider`, and whether a request outside any session may use a community plugin's wire, are passed in by the host at startup through `configureProviderHostPolicy`. When no host passes them (tools, tests), the single-user `self` rules apply.
- `shared` keeps only the registry entries and the parser of these variables. Whether the server settings use the value a player stored is decided by the host, which passes `playerWritable`.
- The desktop shell always passes `DEPLOYMENT_TIER=self` when it starts the server.

### After execution, you must commit

An execution first gets `{ result, commit }` from `executeTurn(...)` or `resumeSuspendedRuntime(...)`:

| Field    | What it is                                           | Notes                                                                                                                                |
| -------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `result` | The business result that can be passed to the client | The `pendingProposals` of the runtime results at every layer have been removed. Only business data remains in `RuntimeResult.output` |
| `commit` | The commit plan handed only to the host              | Contains the top-level and recursive results, the journal, suspensions, hook scope, schema, setup, and clock information             |

Buffered writes are kept in `commit.results[].pendingProposals`, not hidden on the output. The host commits this plan inside the session lock. It does not need to assemble these internal data itself:

```ts
const execution = await executeTurn(input, manifests, deps);
const { result } = execution;
await commitExecution({
  execution,
  store: deps.store,
  completion: {
    kind: "turn",
    turnId: result.turnId,
    durationMs: result.durationMs,
  },
  // A host with a job queue passes its own; see the protocol page.
  enqueueReleasedJobsInTx: refuseReleasedJobs,
});
```

- Resumed executions also pass the whole `execution` to `commitExecution`. The completion policy uses `kind: "resume"`.
- A host that decides not to commit an execution it already has (for example, it finds the session paused just before the commit) calls `abandonExecution({ execution, store })`. Otherwise the execution's `turn_results` rows stay `pending` and look like a crash.
- The commit transaction, and the notifications, snapshots, and memory scheduling after the commit, each follow the [transaction contract](../reference/transactions.md).

> [!WARNING]
> A successful tool call does not mean that the proposal has been saved. It is saved only when the commit succeeds.

### What the server and the test runner share

Both the server and `test-runtime` use `createDefaultToolRegistry({ store, eventDirectory })` and `createDefaultToolApprovalPipeline()`. So the names of the default tools and their source policy are the same. The difference is in the resources:

| Host           | What it injects                                                                                      |
| -------------- | ---------------------------------------------------------------------------------------------------- |
| server         | The actual event schema, character capabilities, persistence resources, and interactive RPC approval |
| `test-runtime` | Isolated resources and a mock gateway                                                                |

When a tool returns `{ kind: "covel.tool-result", content, pendingProposals, emittedEvents? }`, the host first separates and validates the effects in it, and then hands the content to the model. A pure tool that produces no effects can return its content directly. For details, see the [tool contract](../reference/tools.md).

### memory and create

- The unified `search` entry point of memory handles reusing the query embedding and ranking across sources. Tools only convert the results into a display form.
- `createWorld` returns validated, portable content. `writeWorldPackage` handles the optional file export. The database and the "return only" mode use the generated result directly.
- The memory background queue belongs to each `MemorySystem` instance. It is not a process-wide global queue.
- The cursor and content hash of incremental vector indexing are saved in a dedicated `vector_index_progress` table. It is derived index state that can be rebuilt, and it does not take up the plugin data namespace.
- memory uses the store's narrow capability interfaces. The server chooses the embedding, the cross-process lock, the recovery tasks, and the drain policy on shutdown.

For details, see [transactions](../reference/transactions.md) and [world data](../reference/world-data.md).

### The prompt loader of context

The prompt loader is also split by instance:

- The shared templates use the default `loadPrompt`.
- Another template directory is injected through `createPromptLoader(root)`, with the same lookup order as `loadPrompt`. Plugins do not use it: a plugin's templates use the loader of the same name in the SDK, which reads only the English and Simplified Chinese files.
- The public entry of the package does not export the process-wide `setPromptsRoot`.
- `buildContext` assembles prompts through one asynchronous path and reads plugin data as declared by the inputs.

For details, see [prompt structure](../reference/prompt-structure.md).

### What is in the author SDK

The standalone plugin SDK owns these implementations. The host packages only re-export the same ones:

- Locale resolution, token estimation, and the validation and instantiation of dimensions. `@covel/shared` re-exports these definitions.
- Dimension providers import from `@covel/plugin-handlers-utils/dimensions`. Plugins do not go into the shared package to get these operations.
- Condition rules import path reading, comparisons and operator detection from `@covel/plugin-handlers-utils/conditions`; plugins supply data sources and composition rules. Bundled and installed community plugins use the host-provided subpath; see [condition helpers](../reference/extension-points.md#condition-helpers).
- Dice notation and check systems come from `@covel/plugin-handlers-utils/dice`. `dice-check` and `tabletop-rules` share it instead of each copying the rules; see [dice and check systems](../reference/extension-points.md#dice-helpers).
- The UI tool factories and the character field validation are also in the SDK.
- Reading files by locale is placed in the `/prompts` entry, which can be used only in Node. The root entry stays usable in the browser.
- What the host packages re-export includes the error class of tool validation. `shared` also re-exports the SDK’s `ToolError`, fixed error codes, `ToolModelView` and `ReviewAgentOutputPayload`; runtime imports errors, model view and output review types from `shared` and tool helper types from `tools`, without importing the SDK directly.

## Compatibility scope during development

Covel is still in early development, and it targets only the current contracts. When a contract changes, the producers and consumers change together. Old entry points are not kept as aliases, and nothing is written twice. The current rules are:

- Authors use the packageable SDK.
- Concrete store backends are imported from their sub-entries.
- Callers of context must write `await buildContext`.
- The host must keep and commit the execution plan.
- Tool effects must be passed through explicit results and `pendingProposals`.
- Test fixtures and plugin code are updated under the same rules.

> [!WARNING]
> These libraries currently make no promise of a persistence migration across versions. When the store schema or the vector progress table changes, the affected development data must be created again. Do not treat "old data can still be read" or "old entry points still work" as a guarantee.

`pnpm check:boundaries` checks public entry points, dependency declarations, and package direction in production source. Every export in `packages/*` must also have a source importer outside its package (including tests, scaffolds, and scripts), or a reason for keeping it in the check script. Review new cross-package dependencies together with the responsibilities on this page. It also checks that tests and config files referencing another workspace by relative path are covered by the Turbo `lint` / `test` cache (see [commands](./commands.md)).

Tests reach other workspaces only through package entries too. When a package provides fixtures or helpers for other workspaces' tests, it adds a `./testing` subpath to the `exports` of its `package.json`. The entry points to `src/testing.ts`, which re-exports those helpers and says they are for tests only. For example, `@covel/store/testing` provides the record builders of the cross-backend contract tests, and `@covel/ai-provider/testing` provides a function that resets the outbound proxy state between tests. A test package that imports it lists the package as a dependency (a development dependency when only tests use it). A `./testing` entry also needs an importer outside its package, and production source must not import it. Internals that only tests happen to use do not belong in `./testing`.

`pnpm check:boundaries` also scans tests, fixtures, configs and scripts: they must not import or `vi.mock()` a file of another `apps/*` or `packages/*` workspace by relative path. Bundled plugins are exempt, because plugins have no package entries and tests load plugin modules by path. The remaining exceptions are listed in the check script's allowlist, each with a reason, such as mocking a package's internal outbound transport or `runtime` tests importing `test-runtime`, where a dependency would form a cycle. An entry that no longer occurs fails the check, so the list only shrinks.

Standalone `pnpm check:boundaries` also tests its parser. The complete `pnpm check` runs the boundary scanner directly and runs the parser tests through `check:scripts`, without repeating them.

`test-runtime` is mainly a CLI. Its only import entry, `@covel/test-runtime/runtime-loading`, lets plugin tests load runtimes the way the CLI does; `runtime`'s own tests cannot depend on it, because that would form a dependency cycle. Run runtime cases with `pnpm test:runtime`; `pnpm plugin:extract <dir>` executes the entry factory on the author's machine to record registrations and sync declarations, with pure text rewriting owned by `plugin-loader`.

The web app reads theme and color scheme preferences from SettingsStore, resolves the displayed selection, and applies it through its appearance helpers. Display fallbacks leave saved preferences unchanged.

## Optional ensemble providers

plugins/character-agent supplies a reusable actor and plugins/turn-policy one optional policy read service. They compose with dialogue through public SDK contracts, without a framework dependency or privileged host path.

## Theme compilation dependencies

`shared` owns pure theme schemas, CSS policy and the direct `css-tree` dependency, without filesystem access or a dependency on Web. Layout IDs are a low-level shared enum. `plugin-loader` owns file/archive adapters, bitmap checks and content identity; server caches and publishes safe DTOs/resources; web owns appearance application. See the [theme contract](../reference/theme-packages.md#restricted-themes-supplied-by-plugins).

## Real-model submission reports

Model acceptance reuses the API harness and local trace/turn artifacts. `scripts/submission-report.mjs` reads those files and emits fixed categories and numbers; it is outside runtime/provider request paths. Steps, output acceptance and persistence are counted separately; see [real-model acceptance](../ship/real-model.md#submission-acceptance).
