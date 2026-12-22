# Covel package format

There are two kinds of packages. A **world** says what is there and what happens:
its people, places, things and plot. A **plugin** says how something works: rules
that fit any world, or an extension of one world. Both are a folder with a
`package.yaml` and any number of **items**, written the same way.

A package never needs to know which other packages are active. During play, a
host agent reads all of them and connects them; code only keeps the data valid.

## package.yaml

```yaml
kind: world # or plugin
id: mist-harbor # or team/name
name: 雾港
version: 1.0.0
language: zh-CN
start: pier # the opening item
suggests: [covel/dice] # goes well together, not required
```

`kind` and `id` are required. A game has exactly one world and any number of plugins.

|                                                                | World         | Plugin                                                                       |
| -------------------------------------------------------------- | ------------- | ---------------------------------------------------------------------------- |
| `start`, the item the game opens with                          | required      | no                                                                           |
| `needs: [mist-harbor]`; inactive while one of them is missing  | no            | yes                                                                          |
| `suggests`                                                     | yes           | yes                                                                          |
| Notes, characters, places, things, states, playbooks, triggers | yes           | yes                                                                          |
| `type`, `view`, `code/`                                        | no            | yes                                                                          |
| What its triggers read and change                              | its own items | its own, and those of `needs` that are neither secret nor locked for changes |
| `call` in a trigger                                            | no            | yes                                                                          |

A world works on its own: it never requires a plugin. What a package may not have
is reported and left out; the rest of it works.

A small package fits in this one file. `package.yaml` can have `items` of its
own, each with its `type`:

```yaml
kind: world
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

## Who reads a package

- The **host** is the agent that tells the story. It sees everything, secrets too,
  and decides what the player gets to know. It begins with the `start` item, in
  its own words.
- The **keeper** is a second agent. After each story it records what changed and
  the host did not write down: states by their `rule`, who went where, and things
  that changed hands. It sees no secrets and nothing that is locked. Triggers of
  the turn run after it. When it fails, both are tried again before the next turn.
- **Players** see the story, the characters and states that are not secret, where
  they are and what they carry. Notes, playbooks and triggers are only for the
  agents; mark those secret that the player has to find out.

The player plays a `playable` character or one made at the start. It is a character
like any other: it has its own value of every state with `each: character`.

## Items

Everything in a package is an item: a `type`, an `id` and content.

- A Markdown file is one item. Its body is the item's `text`; frontmatter holds
  the other fields. Without frontmatter it is a `note` named after the file.
- A YAML or JSON file holds a list in `items`. Every other field of the file is
  a default for all of its items. A YAML file can hold several documents;
  only `package.yaml` is always one. Tags (`!!set`) and merging (`<<`) are not
  supported.

File and folder names mean nothing, except `code/` and `README.md`, which is for
people. `assets/`, `locales/` and `setup.md` are kept for later and not read yet.

Every item can have:

| Field                     | Meaning                                                                                             |
| ------------------------- | --------------------------------------------------------------------------------------------------- |
| `id`                      | Letters, digits, `-` and `_` of any script. Defaults to the `name`, or to the file name in Markdown |
| `name`                    | Shown to people. Defaults to the `id`                                                               |
| `text`                    | Prose for the host                                                                                  |
| `secret: true`            | Only the host sees it, never a player's screen. Not for a `type`                                    |
| `about: mist-harbor#mara` | Adds to one other item: whoever looks that item up finds this one too                               |
| `keys: [fog, 雾]`         | Extra words that bring this item to the host's attention                                            |

## Types the kernel knows

| Type        | Purpose                                                                                                                                                     |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `note`      | Setting, places, factions, advice for the host. `always: true` keeps it in front of the host every turn; keep those short                                   |
| `character` | A person. `playable: true` offers the character to players, `at: pier` says where they are at the start. Any other fields you like are for the host to read |
| `place`     | Somewhere people and things can be. Any other fields you like are for the host to read                                                                      |
| `thing`     | Something that can be had, given and used up                                                                                                                |
| `state`     | Something that changes during play                                                                                                                          |
| `playbook`  | How to run a kind of scene. The host sees `summary` and reads `text` when it fits                                                                           |
| `trigger`   | Something that must happen when a condition is met                                                                                                          |
| `type`      | Defines a new type for others to fill in                                                                                                                    |
| `view`      | A custom panel; kept for later, has no effect yet                                                                                                           |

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
    by: owner # locked: only this package's code and triggers may change it
```

A value is a number, text, a flag (`true`/`false`), a list of anything, or a record. Without a
`value`, give its `kind`: `number`, `text`, `flag`, `list` or `record`; it starts empty.
A record with `fields` has exactly the fields of its `value` and `fields`; a
kind that `value` already shows need not be repeated.
`rule` says in plain words when it changes, in at most 500 characters. The host and
the keeper follow it.

### thing

```yaml
type: thing
items:
  - id: lamp
    name: 航标灯
    weight: 200 # any other field is for the host and for plugins to read
    stock: { player: 1 } # who has how many at the start
    by: owner # locked: only this package's triggers hand it over
  - id: rope
    name: 绳子
    stock: { mara: 2, pier: 10 }
```

The kernel keeps count of who has how many. A holder is a character, a place, or
`player`: whoever the player plays, also when no character was made. Nobody can
give what they do not have.

- The host and the keeper hand over things that are not locked. They can use one
  up, but never add one to a thing a package made. The host can create new things.
- Lock a thing with `by: owner` when it must only change hands the way your
  triggers say.
- A `secret` thing is no longer secret once the player has it. Let its text say
  what it looks like, and put what it reveals into a secret note.
- `weight` is grams for one of them.

### Where people are

A character starts `at` a place, the player at `start` when that is a place, or else
where the character they play is. The host and the keeper record who goes where.
Without any of this it is unknown where somebody is, and that is fine.

`player` and `none` cannot be the `id` of a character or a place.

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
  `trust[*]` means any of them: it holds as long as one of them meets it. Secret characters of other packages do not count. A sentence `when` is at most 300 characters.
- It fires when the condition becomes true, and again only after it was false in
  between. `once: true` limits it to one time per game. A trigger fires at most once a
  turn. Conditions are looked at again after each pass over the triggers; a value
  that changes back within a pass goes unnoticed.
- `do` has five actions: `set`, `add` (`add: { lamp-oil: -5 }`), `give`, `tell` (the host must bring it into the next
  turn; at most 1,000 characters) and `call: { ability: check, input: {...} }`.
- `give: { thing: key, from: mara, to: player, count: 1 }` hands something over; `count`
  is 1 when left out. `from` and `to` are always written: `to: none` uses it up,
  `from: none` makes a new one. All `give`s of one trigger are one exchange: they
  happen together or not at all.

- Triggers run in the order of their full names, `package#id`, actions in the order written. When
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
runs once a turn, and its answer is given again: have an input, such as `action`
above, that tells two attempts apart.

`ctx` works until `run` ends:

| `ctx`                    | Meaning                                                                                                                                                                |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `random(sides)`          | A whole number from 1 to `sides`. The only source of chance                                                                                                            |
| `get("health[mara].hp")` | The value now. `null` while it is empty, `undefined` for a name that means nothing                                                                                     |
| `await change({...})`    | `{ state, why }` and one of `set`, `add`, `push`, `remove`. Gives the new value of the whole state, also when only `.hp` changed; throws the reason when it is refused |
| `item("mara")`           | An item: `ref`, `type`, `name`, `text`, and in `data` the fields its author added                                                                                      |
| `items("character")`     | All items of a type, of every active package and from this game                                                                                                        |
| `await ask(prompt)`      | A model's answer as text. With fields as second argument, `ask(prompt, { mood: "text" })`, a checked record. Costs time; rarely needed                                 |
| `turn`, `signal`         | Number of the turn; an `AbortSignal` for long work                                                                                                                     |

`add` stops at `min` and `max`; `set` outside of them is refused. `remove` takes one
entry out of a list, found by its value or by its `id` or `name`. Characters come
from other packages, or from the player: take their name as an input. `item` finds
them by the name the host gives, whether ID, full name or display name:

```js
strike: {
  description: "Resolve one blow in a fight. Call it before telling who is hurt.",
  input: { action: "text", target: "text" },
  async run({ target }, ctx) {
    const who = ctx.item(target);
    if (who?.type !== "character")
      return { error: `there is no character "${target}"` };
    const damage = ctx.random(6);
    const health = await ctx.change({
      state: `health[${who.ref}].hp`,
      add: -damage,
      why: "hit in a fight",
    });
    return { damage, hp: health.hp };
  },
},
```

**`onTurnEnd(ctx)`** runs after every turn, once its story is recorded. It can be
`async`, and `ctx.turn` is the turn that ends.
**`guard(change)`** sees every change of this package's own states before it happens,
whoever makes it: `{ state, key, path, before, after }`, with the full names of the
state and the character, the path as a list (`["hp"]`, or `[]` for all of it) and
the whole value before and after. It answers at once, without `await`. The reason
it gives is read by every agent; keep secrets out of it.

`ctx` leaves out the secrets of other packages. Code is plain JavaScript that imports nothing
but its own files in `code/`.

Keep everything a game must remember in states. A variable of the module is shared
by all games, gone after a restart and not touched by undo.

## When something is wrong

One broken item is skipped, and the report names its file, line, item and field.
The rest of the package still works. `covel check <folder>` lists every problem;
with `--allow-code` it also loads `code/index.js` and checks what that exports.
