# Writing a plugin that does something by itself

Most plugins need none of this. Rules in plain sentences, tables (`type`) and panels
(`view`) cover quests, shops and most mechanics; `covel create` writes them from a
description. Read on when a sentence is not enough: something has to be judged or
written every turn, or calculated exactly.

A `runtime` is one such piece of work. Either a prompt does it (an **agent**), or
JavaScript does (a **function**). Copy the one that fits and change it.

## A prompt

One file, `package.yaml`:

```yaml
kind: plugin
id: rumors
name: Rumors
description: Keeps one rumor going around about what the players did.
items:
  - { type: state, id: rumor, name: What people say, value: "" }
  - type: runtime
    id: spread
    at: after # once every turn, when the story is written
    agent: |
      Read this turn's story. When somebody could have seen what happened, set
      "rumor" to one sentence they would tell others, true or only half true.
      Otherwise change nothing.
    read: [story]
    writes: [rumor]
```

The host sees the rumor like any other state and lets people repeat it. It calls the
model a few more times every turn (six at most), so players are asked before it starts.

To run an `after` agent or function only on certain turns, add a
[trigger condition](SPEC.md#trigger) such as `when: { turn: { min: 3 } }`.
This one runs from turn three onward. In `library/personal-story`, a promise or
choice sets a private flag. After the story, `weave` checks that flag and can
write a quest for the next turn. An `every-turn` trigger then clears the flag.

## A function

`package.yaml`, and next to it `code/index.js`:

```yaml
kind: plugin
id: tired
name: Tiredness
description: Every turn makes the players a little more tired, until they sleep.
items:
  - type: state
    id: tired
    name: Tiredness
    value: 0
    min: 0
    max: 10
    by: owner
  - type: runtime
    id: tire
    at: after
    function: tire
    writes: [tired]
  - type: runtime
    id: sleep
    description: Call this when the players sleep through a night.
    function: sleep
    writes: [tired]
```

```js
export function tire(_input, ctx) {
  if (ctx.get("tired") === 10) return;
  const now = ctx.change({ state: "tired", add: 1, why: "a turn went by" });
  if (now === 10) return { notice: "You can hardly keep your eyes open." };
}

export function sleep(_input, ctx) {
  ctx.change({ state: "tired", set: 0, why: "slept through the night" });
  return { rested: true };
}
```

`tire` runs by itself. `sleep` has no `at`, so the host calls it, and
`description` tells the host when. `by: owner` keeps everybody but this plugin from
changing the number.

## What it may touch

A runtime can use only what these three fields name. Leave out what it does not need;
an attempt at anything else fails, and the error says which field to add.

| Field     | For                                            | Example                     |
| --------- | ---------------------------------------------- | --------------------------- |
| `read`    | what it looks at besides its own public states | `[story, thing, character]` |
| `writes`  | its own states, and handing things over        | `[tired, thing]`            |
| `creates` | new items during play                          | `[note]`                    |

When something fails, nothing it did counts and the story goes on.

## Try it

```sh
covel check ./tired --allow-code
covel play ./my-world --with ./tired --allow-code
```

`--allow-code` is only for functions: they run on your computer without a sandbox.

## More

- [When a runtime runs](SPEC.md#when-a-runtime-runs-at): on a button, or to refuse a transfer
- [Everything on `ctx`](SPEC.md#function-runtimes-function): dice, giving things, asking a yes-or-no question
- [What agents get and return](SPEC.md#agent-runtimes-agent)
- Complete ones to read: `library/dice`, `library/light-bag`, `library/personal-story`
