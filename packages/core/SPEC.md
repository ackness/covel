# Covel package format

A world, a gameplay plugin, an extension of someone else's world, and the glue
between two plugins are all the same thing: **a package**. A package is a folder
with a `package.yaml` and any number of **items**.

A package never needs to know which other packages are active. During play, a
host agent reads all of them and connects them; code only keeps the data valid.

## package.yaml

```yaml
id: mist-harbor # or team/name
name: 雾港
version: 1.0.0
language: zh-CN
start: arrival # the opening item; a package with a start can be played
suggests: [covel/dice] # goes well together, not required
```

Only `id` is required. A package that extends others lists them in
`needs: [mist-harbor, covel/weather]`; it stays inactive while one is missing.
A game has exactly one package with a `start`: its world.

A small package fits in this one file. `package.yaml` can have `items` of its
own, each with its `type`:

```yaml
id: night-train
start: departure
items:
  - type: note
    id: departure
    text: The last train leaves at midnight. Nobody else is on the platform.
  - type: character
    id: conductor
    text: Punches every ticket twice and never says why.
```

## Items

Everything in a package is an item: a `type`, an `id` and content.

- A Markdown file is one item. Its body is the item's `text`; frontmatter holds
  the other fields. Without frontmatter it is a `note` named after the file.
- A YAML or JSON file holds a list in `items`. Every other field of the file is
  a default for all of its items. A YAML file can hold several documents;
  only `package.yaml` is always one. Tags (`!!set`) and merging (`<<`) are not
  supported.

File and folder names mean nothing, except `code/`, `assets/`, `locales/`,
`setup.md` and `README.md`.

Every item can have:

| Field                     | Meaning                                                                                             |
| ------------------------- | --------------------------------------------------------------------------------------------------- |
| `id`                      | Letters, digits, `-` and `_` of any script. Defaults to the `name`, or to the file name in Markdown |
| `name`                    | Shown to people. Defaults to the `id`                                                               |
| `text`                    | Prose for the host                                                                                  |
| `secret: true`            | Only the host sees it, never a player's screen. Not for a `type`                                    |
| `about: mist-harbor#mara` | Adds to another item: whoever looks that item up finds this one too                                 |
| `keys: [fog, 雾]`         | Extra words that bring this item to the host's attention                                            |

## Types the kernel knows

| Type        | Purpose                                                                                                                   |
| ----------- | ------------------------------------------------------------------------------------------------------------------------- |
| `note`      | Setting, places, factions, advice for the host. `always: true` keeps it in front of the host every turn; keep those short |
| `character` | A person. `playable: true` offers the character to players. Add any other fields you like                                 |
| `state`     | Something that changes during play                                                                                        |
| `playbook`  | How to run a kind of scene. The host sees `summary` and reads `text` when it fits                                         |
| `trigger`   | Something that must happen when a condition is met                                                                        |
| `type`      | Defines a new type for others to fill in                                                                                  |
| `view`      | A custom panel (reserved; states get a panel by default)                                                                  |

**A type nobody defines is fine.** The item is material the host can find and
read. When a package that defines the type is active, matching items are checked
against it. An item that does not fit stays readable material, with a notice.

### state

```yaml
type: state
items:
  - id: lamp-oil
    name: 灯油
    value: 40 # the starting value; its kind is the state's kind
    min: 0
    max: 100
    rule: 灯塔每亮一小时大约用掉 5，有人添油时增加。
  - id: harbor-open
    value: true
  - id: sky
    value: 晴
    options: [晴, 雨, 雾]
    rule: 随时间自然变化，一天最多变两次。
  - id: trust
    each: character # one value per character
    value: 0
    min: -5
    max: 5
    rule: 角色看到玩家守信或失信时变化，一次最多 1。
  - id: health
    each: character
    value: { hp: 10, wounds: [] }
    fields: { hp: { min: 0, max: 10 } }
    by: code # only this package's code and triggers may change it
```

A value is a number, text, a flag (`true`/`false`), a list or a record. Without a
`value`, give its `kind`: `number`, `text`, `flag`, `list` or `record`; it starts empty.
A record with `fields` has exactly the fields of its `value` and `fields`; a
kind that `value` already shows need not be repeated.
`rule` says in plain words when it changes. The host and the keeper follow it.

### trigger

```yaml
type: trigger
items:
  - id: lamp-out
    when: { lamp-oil: { max: 0 } } # an object: checked by code
    do:
      - set: { harbor-open: false }
      - tell: 灯灭了。港外传来撞船的声音。
  - id: first-alone
    when: 玩家第一次独自走进灯塔 # a sentence: judged by an agent
    once: true
    do:
      - tell: 楼上有脚步声。
```

- A condition object compares states: `lamp-oil: 0` (equal), or `is`, `not`,
  `min`, `max`, `in`, `has`. Several entries must all hold. Combine with `all`, `any` and
  `not`. `turn` is the number of the current turn. `trust[mara]` names one character,
  `trust[*]` means any of them. A sentence `when` is at most 300 characters.
- It fires when the condition becomes true, and again only after it was false in
  between. `once: true` limits it to one time per game. A trigger fires at most once a
  turn. Conditions are looked at again after each pass over the triggers; a value
  that changes back within a pass goes unnoticed.
- `do` has four actions: `set`, `add`, `tell` (the host must bring it into the next
  turn; at most 1,000 characters) and `call: { ability: check, input: {...} }`.

- Triggers run in the order of their names, actions in the order written. When
  an action fails, the rest of that trigger is skipped and the problem reported.
- A comparison with a state that has no value yet is neither true nor false, so
  nothing fires on it, also not inside `not`.
- In YAML, quote names with brackets: `when: { "trust[mara]": { min: 3 } }`.

There is no arithmetic and there are no variables. For more, write a `playbook`
or code.

### type

```yaml
type: type
items:
  - id: weather
    fields:
      effect: text
      danger: { kind: number, min: 0, max: 3, optional: true }
```

`fields` describes the additional fields; `name`, `text` and the other common
ones are always there. Others then write `type: weather`. If two active packages define the same type,
write its full name, `covel/weather#weather`.

## Naming other items

Inside a package use the bare `id`; it only ever means an item of the same
package. For another package's item write `package#id`. Type names are the
exception: a bare type name means the type this package defines itself, or else
the one active package that defines it. `health[mara].hp` reaches into one character's record.

Extensions only add. No package can change or remove another package's items.

## Code

Write code only for what must be computed exactly: dice, combat, trade.
`code/index.js` has one default export:

```js
export default {
  abilities: {
    check: {
      description:
        "Decide an uncertain action by dice. Call it before telling the outcome.",
      input: {
        action: "text",
        bonus: { kind: "number", min: -5, max: 5, optional: true },
      },
      run({ bonus = 0 }, ctx) {
        const roll = ctx.random(20) + bonus;
        return { roll, success: roll >= 12 };
      },
    },
  },
  // onTurnEnd(ctx) {}
  // guard(change) { return "reason to refuse" }
};
```

Field shorthand is the same everywhere: a kind, or an object with `kind` and its
limits.

**`run(input, ctx)`** gets the checked input. The host reads what it returns, any
JSON value, and tells the story from it. When something is not possible, return
why. When `run` throws or takes longer than 20 seconds, its changes are undone and
the host only learns that the ability failed. The same ability with the same input
runs once a turn and then gives the same answer again: have an input, such as
`action` above, that tells two attempts apart.

`ctx` works until `run` ends:

| `ctx`                    | Meaning                                                                                                                                |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| `random(sides)`          | A whole number from 1 to `sides`. The only source of chance                                                                            |
| `get("health[mara].hp")` | The value now, `undefined` when there is none                                                                                          |
| `await change({...})`    | `{ state, why }` and one of `set`, `add`, `push`, `remove`. Gives the state's new value, throws the reason when it is refused          |
| `item("mara")`           | An item: `ref`, `type`, `name`, `text`, and its other fields in `data`                                                                 |
| `items("character")`     | All items of a type, of every active package and from this game                                                                        |
| `await ask(prompt)`      | A model's answer as text. With fields as second argument, `ask(prompt, { mood: "text" })`, a checked record. Costs time; rarely needed |
| `turn`, `signal`         | Number of the turn; an `AbortSignal` for long work                                                                                     |

`add` stops at `min` and `max`; `set` outside of them is refused. Characters come
from other packages, or from the player: take their name as an input. In
`[...]` and in `item` a name works as the host gave it, whether ID, full name or
display name:

```js
strike: {
  description: "Resolve one blow in a fight. Call it before telling who is hurt.",
  input: { action: "text", target: "text" },
  async run({ target }, ctx) {
    if (ctx.item(target)?.type !== "character")
      return { error: `there is no character "${target}"` };
    const damage = ctx.random(6);
    const health = await ctx.change({
      state: `health[${target}].hp`,
      add: -damage,
      why: "hit in a fight",
    });
    return { damage, hp: health.hp };
  },
},
```

**`onTurnEnd(ctx)`** runs after every turn, once its story is recorded.
**`guard(change)`** sees every change of this package's own states before it happens,
whoever makes it: `{ state, key, path, before, after }`, with the full names of the
state and the character and the whole value before and after. It answers at once,
without `await`. The reason it gives is read by every agent; keep secrets out of it.

Code sees no secrets of other packages. It is plain JavaScript that imports nothing
but its own files in `code/`.

Keep everything a game must remember in states. A variable of the module is shared
by all games, gone after a restart and not touched by undo.

## When something is wrong

One broken item is skipped, and the report names its file, line, item and field.
The rest of the package still works. `covel check <folder>` lists every problem;
with `--allow-code` it also loads `code/index.js` and checks what that exports.
