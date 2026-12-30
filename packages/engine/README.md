# @covel/engine

**0.1.x is an experimental preview.** The API may change between releases.

Run a Covel game inside your app. You supply trusted gameplay plugins, the UI and
optionally a model. The engine runs calls, records steps and reconstructs game
state from the log. It starts no server and includes no worlds or model clients.

From the Covel checkout, run `pnpm install --frozen-lockfile` and
`pnpm run build:engine`. Install the built package in your app or use
`pnpm --dir packages/engine pack` to produce a tarball. The `prepack`
hook does a clean build automatically. The package ships ESM
and TypeScript declarations. Its two runtime dependencies are `zod` and
`intl-messageformat`.

## Node 26 and TypeScript

This example uses a deterministic host callback. Save it as `game.mts` and run
`node game.mts`. A game without model calls can omit the model entirely.

```ts
import { createEngine, definePlugin, kernel, main, type EngineOptions } from "@covel/engine";
import { model } from "@covel/engine/contracts";

const guide = definePlugin({ id: "demo.guide", uses: { model } }).provide(main, {
  takeOver: async () => null,
  async respond({ text }, ctx) {
    const reply = await ctx.use.model.text({
      purpose: "narrate",
      messages: [{ role: "user", text }],
    });
    await ctx.show({ type: "text", text: reply.text });
    return null;
  },
});

const options: EngineOptions = {
  plugins: [guide],
  model: { text: ({ messages }) => ({ text: `The cave echoes: ${messages.at(-1)?.text}` }) },
};
const engine = createEngine(options);
const setup = { id: "cave", main: guide.id, plugins: [guide.id] };
const game = await engine.createGame(setup);
await game.resume(); // Run the opening handoff.
const turn = await game.call("main@1/respond", { text: "Hello!" });
if (!turn.ok) throw new Error(turn.error.message);
for (const shown of game.steps().at(-1)!.shows) console.log(game.render(shown));
```

Install plugins once per engine. Select the active plugin IDs and `main` for
each game. Pass `texts` by plugin ID, then language tag, then message key.
Use `game.subscribe` for events and `game.views()` for current panels.
Host plugins such as storage and models are active automatically. Import
gameplay and media contracts from `@covel/engine/contracts`, for example
`check` for `check@1` or `encounter` for `encounter@1`.

## Browser, Electron renderer, Unity WebView and Godot HTML5

Bundle your ESM entry with a browser bundler that resolves package imports.
Use a modern secure context with Web Crypto (`crypto.randomUUID`), `Intl`,
`structuredClone`, `TextEncoder` and `AbortController`. For Unity or Godot, run
the bundle in the web view or HTML5 page and send JSON actions and rendered
blocks across the host bridge.

Here the player supplies their own key (BYOK). Use only a trusted endpoint that
accepts the Covel request and returns JSON with a `text` field. Keep keys out
of game settings, saves, error messages and logs. A native host can instead
implement the callback over its own bridge and keep credentials there.

```ts
async function startInView(playerKey: string) {
  const embedded = createEngine({
    plugins: [guide],
    model: {
      async text(request, signal) {
        const response = await fetch("/api/story", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${playerKey}` },
          body: JSON.stringify(request),
          signal,
        });
        if (!response.ok) throw new Error("Story request failed");
        return response.json();
      },
    },
  });
  const session = await embedded.createGame(setup);
  await session.resume();
  return session;
}
```

The adapter provides `model@1` under `host.model` by default. Set `id` to
choose another plugin ID. Set `supportsParallelText: true` only if concurrent
calls are safe. Text replies can include `toolCalls`, `model` and
`usage: { input, cached, output }`. Forward the signal so `game.stop()` can
cancel ongoing work. You can also pass a host plugin directly, including one
built with `createHostModelPlugin(adapter)`.

The third argument of `text(request, signal, { preview, emit, language })`
provides the game language and two async callbacks. When `request.preview`
is true, call `await preview(chunk)` as text arrives. Use `await emit(kind, data)`
for transient JSON events. Neither callback writes to the save. Return the
complete text at the end. Missing usage is marked unreported.

Implement `contextBudget({ purpose }, signal)` to return a compaction hint
such as `{ compactAtChars: 96000 }` or `null` when unknown. If the provider
rejects a prompt for length before producing output, throw
`fail("unavailable", CONTEXT_LIMIT)`. Import `fail` from `@covel/engine` and
`CONTEXT_LIMIT` and `isContextLimit` from `@covel/engine/contracts`. Other
Covel errors and aborts propagate. Ordinary adapter errors become
`unavailable`, so keep error messages safe to display.

An optional `decide({ purpose, state, id, question }, signal)` adds `decision@1`.
It runs once per question in a batch. Return `{ choice, confidence }` with a
criteria key, zero-based score or boolean, and confidence from 0 to 1.
For a false answer, the probability of true is `1 - confidence`. Usage is
summed across the batch and marked unreported if any answer lacks reported
usage. The last supplied model name identifies the batch. Return
`{ refusal: true }` to decline an individual question.

## Save, undo and branch

Continue the Node example. Export includes every step, including branches left
behind by undo. Import into an unused game ID with the same gameplay plugins
installed. The kernel checks the log and restores it atomically.

```ts
const undo = await game.call(`${kernel.name}/undo`, null);
if (!undo.ok) throw new Error(undo.error.message);
const json = JSON.stringify(await engine.exportSave(game.id));

const next = createEngine(options);
const copy = await next.importSave("cave-copy", JSON.parse(json));
const branch = await copy.call("main@1/respond", { text: "Follow the stream." });
if (!branch.ok) throw new Error(branch.error.message);
console.log(copy.steps().length, copy.allSteps().length);
```

Use `openGame(id)` for a game already in storage. Call
`game.call(kernel.name + "/goto", { step: seq })` to branch from a specific
step. The snapshot uses the CLI and browser format `{ covel: 1, steps }`.
CLI and web import also require an origin with an installed world and matching
plugins. Display titles, external asset files, plugin code and host configuration
are excluded.

The default in-memory store lasts for the engine's lifetime. Set `storageLimits`
to adjust its game, step and UTF-8 byte caps. To share or persist games, supply
`storage` as a `createMemoryStorage()` instance or a `storage@1` host plugin.
A `storage@1` host in `plugins` is also detected automatically. Only use
`storageLimits` with the default store. Import requires the storage plugin's
atomic `restore` method.

## License

MIT. Dependencies retain their own licenses.
