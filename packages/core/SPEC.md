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

|                                                                 | World         | Plugin                                                                             |
| --------------------------------------------------------------- | ------------- | ---------------------------------------------------------------------------------- |
| `start`, the item the game opens with                           | required      | no                                                                                 |
| `needs: [mist-harbor]`; inactive while one of them is missing   | no            | yes                                                                                |
| `suggests`                                                      | yes           | yes                                                                                |
| Notes, characters, places, things, states, playbooks, triggers  | yes           | yes                                                                                |
| Filling in the types of plugins, with sentences                 | yes           | yes                                                                                |
| `type`, `view`, `code/`; `each`, `apply`, `notice` in a trigger | no            | yes                                                                                |
| What its triggers and effects read and change                   | its own items | its own, and non-secret items of `needs` (locked ones too, once the player agrees) |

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
  that changed hands. It sees no secrets and nothing that is locked.
- The **judge** says which events of triggers happened in the story, if the host has
  not reported them. It can be a decision model or a language model, writes nothing
  and changes nothing. When the judge or the keeper fails, both are tried again
  before the next turn.
- **Players** see the story, the characters and states that are not secret, where
  they are and what they carry, and the panels and notices of plugins. Notes, playbooks and triggers are only for the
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

File and folder names mean nothing, except `code/`, `README.md`, which is for
people, `covel.lock.yaml`, which `covel rules` writes, and root `idea.md` and
`idea.record.yaml`, which `covel create` uses. `assets/`, `locales/`
and `setup.md` are kept for later and not read yet.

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
| `trigger`   | Something that must happen, when a condition is met or an event took place                                                                                  |
| `rule`      | What happens, in plain sentences. They become triggers once you have confirmed them                                                                         |
| `type`      | Defines a new type for others to fill in                                                                                                                    |
| `view`      | A panel for the player that lists the items of a type, with a button if you like                                                                            |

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
- While a plugin's file with `secret:` in it has an error, the whole plugin stays
  inactive, and players are told only that: what a broken entry was cannot be
  told from its remains. It counts as not installed: what another plugin says in
  its own words is shown. `covel check` shows its author where the error is.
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
    when: { lamp-oil: { max: 0 } }
    do:
      - set: { harbor-open: false }
      - tell: 灯灭了。港外传来撞船的声音。
  - id: exchange
    event: 玩家把航标灯还给玛拉
    repeat: once
    do:
      - give: { thing: lamp, from: player, to: mara }
      - give: { thing: key, from: mara, to: player }
  - id: drifting-boat
    when: { tide: 涨 }
    chance: 0.3
    do: [{ tell: 一条没人的渡船撞上木桩。 }]
  - id: persuade
    event: 玩家请求林澄开船
    when: { at: { who: player, place: pier } }
    cases:
      - { if: 说得诚恳, do: [{ add: { "trust[lin-cheng]": 1 } }] }
      - { if: 出言威胁, do: [{ add: { "trust[lin-cheng]": -2 } }] }
  - id: fog-stops-boats
    when: { sky: 雾 }
    forbid: 开船出港
```

**What sets it off.** At least one of:

- `when`: what must be true. Checked by code.
- `event`: what must have happened, in one sentence of at most 300 characters. The
  host reports it while it settles the turn; a judge looks for what the host missed
  once the story is told. With a `when` next to it, the event only counts while
  that holds.

| In `when`                                    | Holds when                                                                     |
| -------------------------------------------- | ------------------------------------------------------------------------------ |
| `lamp-oil: 0`                                | the state has this value                                                       |
| `lamp-oil: { min: 1, max: 9 }`               | it is within; also `is`, `not`, `in: [a, b]`, and `has` for an entry of a list |
| `"trust[mara]": { min: 3 }`, `"trust[*]": …` | one character's value; `*` means at least one of them                          |
| `has: { who: player, thing: lamp, min: 1 }`  | somebody, or a place, has so many; `min` is 1 when neither is given            |
| `at: { who: player, place: pier }`           | the player or a character is there; not while that is unknown                  |
| `turn: { min: 5 }`                           | the number of the current turn                                                 |

Several entries must all hold. Combine with `all`, `any` and `not`. Quote names with
brackets. A comparison with a state that has no value yet is neither true nor
false, so nothing comes of it, also not inside `not`. Secret characters of other
packages do not count for `*`.

**How often.** Without `repeat`, each time `when` becomes true, or each time the
event happens. `repeat: every-turn` acts at the end of every turn in which `when`
holds; it cannot have an `event`. `repeat: once` ends after it has taken effect one
time in a game. `chance: 0.3` lets the kernel draw each time. A trigger is dealt
with at most once a turn, also when the draw failed or it could not take effect.

**What it does.** `do` is a list of actions. They take effect together or not at all,
and nobody has to repeat them:

| Action                                                 | Meaning                                                                                                                     |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| `set: { harbor-open: false }`, `add: { lamp-oil: -5 }` | changes states                                                                                                              |
| `give: { thing: key, from: mara, to: player }`         | hands over `count` of a thing, 1 when left out. Always write both ends: `to: none` uses it up, `from: none` makes a new one |
| `tell: 灯灭了。`                                       | the host brings this into the story; at most 1,000 characters                                                               |
| `reveal: clock-truth`                                  | a secret item of this package is no longer secret; the player can read it from then on                                      |
| `end: 渡轮靠岸，你平安到达。`                          | an ending; a game has one at most and can go on after it                                                                    |

- `cases` stands in for `do` when an event can go several ways: two to six of them,
  each with a short `if` and its own `do`. At most one is chosen, none when it is
  not clear which.
- `forbid` stands in for `do` when something should not happen: the host reads it as
  long as `when` holds. It is advice for the story, nobody checks the text. What
  must not happen needs its own `when`: take the ticket only once the fog is gone.
- After any change, whoever made it, the triggers whose `when` became true act at
  once, in the order of their full names, `package#id`. If the order matters, say so
  in the conditions.
- A handover that belongs to an event happens as a whole. When the host or the keeper
  records only one part of it, before the event was settled or in the same turn
  after it, it is sent back. So it is when the host does it while the `when` of the
  event does not hold yet. The host can say that it is another handover; then only
  the host can report the event in that turn.
- What a trigger did after a story is told in the next one, and is recorded already.
  Nobody records it again while it is told, and the judge does not look for the
  same event there.
- When a trigger and an agent both change the same state for the same reason, it
  counts twice. Lock a state with `by: owner` when only your triggers should change it.
- What comes after the story waits for the next turn when it would give something
  away: `reveal`, `end`, and a secret thing for the player. Of an event, the host
  first says whether it really happened, the way it was found. The rest takes effect as the next turn
  begins, also when its `when` no longer holds by then.
- When it cannot take effect, because somebody lacks the thing, say, nothing of it
  does. Of an event, the host learns why. One with only a `when` tries again in the
  next turn while that still holds, and its author gets a notice.

There is no arithmetic and there are no variables. For more, write a `playbook`
or code.

**For every item of a type.** A plugin that defines a type says once what happens to
all of its items, whoever wrote them:

```yaml
kind: plugin
id: quests
items:
  - { type: type, id: quest, fields: { steps: [event], reward: effect } }
  - type: trigger
    id: finish
    each: quest
    event: steps
    do: [{ notice: 完成「{name}」 }, { apply: reward }]
```

`each` names a type of this package or of one in `needs`, and `event` the field of it
that holds the events. The trigger acts one time for each item, when the last of
its events has happened. It has nothing but `each`, `event` and `do`. Two more
actions are for plugins:

| Action                   | Meaning                                                                                                                                                    |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apply: reward`          | the effect in this field of the item takes effect, only with `each`. It stands apart: when it cannot, the rest of `do` has happened all the same           |
| `notice: 完成「{name}」` | shown to the player as it is, at most 300 characters; the host does not tell it. With `each`, `{name}` is the name of the item. In any trigger of a plugin |

### rule

What happens in a world, in the author's own words:

```markdown
---
type: rule
---

- 玩家把航标灯还给玛拉时，玛拉把铜钥匙给玩家，只给一次。
- 每次涨潮有三成概率，一条没人的渡船撞上木桩。
- 雾大时不能开船。
```

One line is one rule, together with the lines indented below it. In a YAML file, each
entry of `items` is one, in its `text`. `secret: true` makes what comes of the file
secret.

A game never reads the sentences. `covel rules <dir> --model <slot>` has a model turn
each of them into a `trigger`, plus a hidden counter when something has to happen
several times, and then says in plain words what the sentence will do. That text is
made from the trigger by code, not by the model:

```text
1. 玩家把航标灯还给玛拉时，玛拉把铜钥匙给玩家，只给一次。
   当：玩家把航标灯还给玛拉（只一次）
     玩家 → 玛拉  航标灯 ×1
     玛拉 → 玩家  铜钥匙 ×1
```

`covel rules <dir> --confirm 1,3` (or `all`) puts those in force. What they became is
kept in `covel.lock.yaml`, which belongs to the package: publish it, do not edit it. A
rule is not in force while it is not translated, not confirmed, or changed since.
`covel check` names those; the rest of the package works. Both also point out what can
never happen, because it waits for a locked state that nothing sets to that value. When a rule needs something
that is not there, a thing nobody defined, say, you are told what is missing. The same
command with `--model` translates again what does not fit the package any more, and you
confirm it again.

The sentences in `effect` fields, see `type`, are translated and confirmed by the same
command, in one list with the rules. Give the plugin that defines the type as well:
`covel rules <dir> --with <dir of the plugin>`.

To be exact, write a `trigger` yourself.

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

Two kinds of fields are filled in with sentences, and the kernel acts on them:

| Kind     | What others write there                                                                                         | What comes of it                                                                                                       |
| -------- | --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `event`  | what has to happen, in one sentence of at most 300 characters. `[event]`: a list of up to 20, one after another | host and judge look for it as for the `event` of a trigger, one time in a game each, and only for the one that is next |
| `effect` | what changes then, in one sentence of at most 300 characters                                                    | fixed actions, once its author has confirmed them like a `rule`. The plugin, or a button, only says when               |

A world that fills in the `quest` from above writes nothing but text:

```yaml
type: quest
items:
  - id: cracked-lens
    name: 裂开的镜片
    text: 灯塔的镜片不对劲，查清楚再告诉玛拉。
    steps: [玩家亲眼看到镜片上的裂痕, 玩家把裂痕的事告诉玛拉]
    reward: 玛拉给玩家 5 枚铜币
```

- The plugin knows neither Mara nor the coins. An effect acts for the package that
  wrote the sentence and may do what a trigger of that package may, also with its locked things.
- An effect happens as a whole or not at all, and one time in a game unless the
  sentence says that it can happen again. What it asks for, such as both being at the pier, is
  checked at that moment.
- An item with events and an effect: the effect waits until all of the events have
  happened. Neither a plugin nor a button gets around that. When the effect cannot
  take effect then, the item is finished all the same, and a button can try again.
- As long as an effect may still happen, the host and the keeper do not carry out its
  exact transfers in its place. The host is told so and can say that a transfer is a
  separate one. So no reward is given twice.
- Other packages do not learn of a `secret` item before all of its events have
  happened, unless a trigger does `reveal` it earlier. Then it is no longer secret.
- A type has at most one field with events, and every item of it fills it in. An effect
  can be left out where the type says `{ kind: effect, optional: true }`.
- A saved game remembers how many events have happened, not their words. To start an
  item over after changing its list, give it a new `id`.
- While no active package defines the type, the item is material to read and nothing
  comes of its sentences. What must happen in any case belongs in a `rule`. Name the plugin in
  `suggests`, so that people and `covel check` know about it.

### view

```yaml
type: view
items:
  - id: board
    name: 任务
    list: quest
    show: [name, text, steps, reward]
    button: { text: 领取, apply: reward }
```

A panel for the player with the items of one type that are not secret. `list` names a
type of this package or of one in `needs`. `show` takes `name`, `text` and fields of the
type, in the order in which they appear. Of a list of events, the player sees the
ones that have happened, the next one, and how many are left after it.

`button` lets the player set off the effect in a field. It asks no model. It waits until
the last turn is recorded, counts as a part of that turn and is undone with it; the
next story tells of it. The player sees whether it works now and, if not, why. How a
panel looks is up to the app, and a view holds no script.

## Naming other items

Inside a package use the bare `id`; it only ever means an item of the same
package. For another package's item write `package#id`. Type names are the
exception: a bare type name means the type this package defines itself, or else
the one active package that defines it. `health[mara].hp` reaches into one character's record.

No package can remove another package's items. An extension can change a
dependent package's non-secret states and things, or replace a public rule of
its world, once the player agrees.

## Extensions of a world

An extension is a plugin with `needs: [<world>]`. The smallest one changes a
world rule in a single sentence:

```yaml
kind: plugin
id: cheaper-lamp
needs: [mist-harbor]
language: zh-CN
items:
  - type: rule
    id: alt-exchange
    text: 还灯改成给两枚铜币。
```

Translate and confirm its rules with `covel rules <dir> --with <world-dir> --model <slot>`
and `--confirm all`. During translation, the model sees the world's replaceable
public rules and can emit a trigger with `replaces: mist-harbor#exchange`,
writing only what changes. Any omitted `event`, `when`, `repeat` or `chance`
stays as in the world's rule (evaluated with the world's own permissions, so a
hidden counter still counts from where it was), and `repeat: once` cannot be
relaxed. Steps, effects, `each` triggers, plugin triggers, and secret rules
cannot be replaced.

- Triggers and effects of an extension can read and change non-secret states
  and transfer non-secret things of any package in `needs`, including ones
  locked with `by: owner`. Secret targets are always refused.
- A replaced rule keeps the world rule's name for `repeat: once` history and
  runs with the extension's own permissions. For condition triggers (not events
  or `every-turn`), replacements that inherit the original `when` share the
  original rule's `armed` and `held` record—each false-to-true cycle takes
  effect at most once and any deferred `held` runs under whichever rule is
  active at the next turn start. Replacements with their own `when`, as well as
  `event` and `every-turn` replacements, keep their own per-package `armed` and
  `held` records so a pending `held` waits until that package returns.
- The package ID `mine` is reserved.

**What players are asked.** Pure material, and plugins that only touch their own
items, activate without asking. Whenever an extension writes another package's
states or things or replaces a world rule, the kernel lists every resolved
change in plain language (one entry per rule sentence, standalone trigger, or
effect, showing only its first waited step plus the count of remaining steps
while the key still covers them all; before and after for replacements,
showing a replaced public rule's source sentence when neither the sentence nor
its compiled items mention or reference any secret across the manifest's
packages; any secret name or value written only as a generic placeholder,
including in state paths, type, panel and target package names; and an extension's own secret rules/effects (whose when/event/`each` condition, written
string values, and written object keys are hidden while targets and numeric
changes stay visible); duplicate names tagged with their package name
(or an ordinal by ref when package names do not separate them, never internal
IDs);
and whether `code/` is present) along with a SHA-256 behavior key, and asks the
player once per package (`--agree <id>` outside a terminal). Raw rule internals
never leave the kernel. Until the player agrees, the extension and anything
that `needs` it stay inactive while the world plays on.

- If two extensions that are both enabled replace the same world rule, the
  player picks one: `agree` answers `conflict` and hands back the manifest with
  the options that really clash. An extension still waiting for something it
  `needs` is no option, and picking it holds nothing else up; once that arrives
  and it clashes with an enabled one, the player is asked then. Uninstalling
  the chosen one restores the world's original rule.
- Only items whose current behavior keys were agreed to are allowed to run,
  including when rebuilding an earlier turn's library for panels or catch-up.
  Re-agreeing adds new keys onto previously agreed keys rather than replacing
  them (undo still rolls them back with the log), so earlier turns' panels and
  buttons remain valid. Updating an extension asks again whenever changes are
  added or altered (including renaming or copying a trigger, editing a counting
  rule's event, changing an effect sentence, its waited events, or which
  trusted triggers/buttons—the item's own package, the type's plugin, the item
  package's transitive `needs`, or the world—run it, or a world upgrade
  changing an inherited condition, repeat mode, or counting rule). Editing
  prose, removing a rule, or a world upgrade that deletes a replaced target
  does not ask again; a missing target simply skips that one replacement with
  a notice.
- When an unrelated plugin uses `each` + `apply` to automatically execute
  effects on items of another package (including the world) outside that item's
  trusted executors, consent is asked on the **executing plugin's** manifest
  (one entry per `(trigger, item)` pair with any installed package, agreed to
  or not; one package's secret items share a single redacted entry) so
  installing or removing unrelated packages never invalidates an existing
  package's agreement. Unagreed pairs simply skip execution while
  both packages remain active, and agreeing mid-game applies from the next
  story without retroactively firing already-finished items.
- Adding or agreeing to an extension mid-game takes effect from the next story:
  new characters, places, things, rules and panels appear in `view()` once that
  story records them in the log.

**What stays after uninstall.** Characters, places and things an extension
brought into a game remain in that game after the package is removed, with
their first-seen starting place and opening stock fixed (so reinstalling an
edited package does not shift counts) and their locks removed while secrets
stay secret. If a reinstalled package reuses an existing `brought` ID with a
different item type, the original entity stays in the game and the conflicting
item is skipped with a notice. States, triggers and panels stop running when
the package is gone, but recorded values stay in the log and pick up where they
left off if the package is installed again. If an earlier turn still needed
settling when a package with rules, types, code or effects went missing or
lacked consent, that turn is caught up as a summary only so half of a trade is
never recorded alone. In `covel play`, broken extra `--with` packages are
disabled with a warning naming their directory and reason while the world plays
on.

### Adding during play

During `covel play`, a player can extend the current game from a single sentence
without editing the world files:

- `/add <sentence>` runs the same authoring agent as `covel create` in extension
  mode (using the host model and host timeout), translates any new rules and
  plugin-table effects, checks the combined additions without `brought`
  entities, and shows a plain-language summary of what will be added (including
  the resolved conditions, repeat mode, and actions of every new rule and
  plugin-table effect—without repeating entries already listed in cross-package
  consent—plus host-visible custom fields and `always` flags) and what
  world/plugin items will change. Nothing is written to the log until the player
  agrees (`y`, or `--agree mine` with `--say`); one agreement confirms both
  consent and rules. `agreeAddition` only accepts the last manifest shown by
  that game instance (returning a refreshed manifest if anything changed or the
  game was reopened) and re-checks the candidate in the live library (with
  `brought` and the chosen replacements) before writing to the log. Additions
  take effect from the next story, when the host is told what actually took
  effect (once, without falling back to the raw player note), and roll back
  completely with `/undo`.
- Active additions combine into a game-local extension with reserved ID `mine`
  and `needs: [<world>]`. The agent only sees public items (quests up to the
  current step), public states, and earlier `mine` additions—never secrets or
  host-improvised `session` items. It can add new items, rules, and rows for
  active plugin tables, but cannot modify existing items, reuse an ID already
  used in the game (including removed ones), or write `code/`, `type`, `view`,
  or `each`. Names that happen to match a hidden world secret are accepted and
  shown verbatim as coincidence, while inherited world text and foreign item
  names stay redacted and references to secret items fail the same way as
  unknown items.
- `/added` lists active additions by their monotonic number; `/remove <n>`
  removes one if no remaining addition references any of its IDs in its items or
  lock (whether currently active or not). Removing an addition clears `mine`'s
  per-package trigger/held record for its removed replacements while keeping
  `firedEver`, shared records, and other replacements intact; entities already
  brought into play stay per the uninstall rules above, and remaining additions
  stay visible on current panels while old-turn catch-up still records
  summary-only if a rule-bearing addition from that turn was removed.
- `/export <dir>` writes the active additions as a normal extension package
  (`package.yaml`, `items.yaml`, `covel.lock.yaml`) using the directory name as
  the package ID and name (refusing any package ID already seen in the game,
  whether installed, active, or in `brought`) and the world's language (without
  player notes, numbers, or `mine`), after verifying in a blank game that the
  active item sets, rules, effects, starting places, stock holders, and `about`
  targets match and that each file fits within the 1 MB per-file package limit.
  Existing directories are never overwritten.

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

## covel create

To build a world without learning YAML, put a folder with a single `idea.md` and
write your world any way you like — notes, headings, bullets, rough scenes, even
things you have not decided yet.

```bash
covel create <dir> --model <slot> [--with <plugin-dir>]...
covel create <dir> # review the checklist without calling a model
```

`covel create` has a model organize `idea.md` into items and rules, lists what it
extracted beside your original lines, asks about unclear or missing points, and
offers optional suggestions separately. In a terminal it walks through each
question (Enter accepts the suggestion) and each suggestion (Enter drops it),
appends your choices to the end of `idea.md`, organizes again, and translates
rules and effects for you to confirm. Outside a terminal, apply choices with:

```bash
covel create <dir> --model <slot> --keep 1,3 --drop 2 --answer "4=on the second floor" --defaults
```

`--answer` also edits a suggestion before keeping it; `--defaults` accepts the
suggested answer for every unanswered question.

Edit `idea.md` as your source of truth and re-run `covel create <dir> --model <slot>`
whenever it changes (keep passing the same `--with` plugins; to drop a plugin, copy
`idea.md` alone into an empty folder). Both `covel create` and `covel rules` check
every `--with` package before anything else and stop without writing, not even
finishing an interrupted write, if one cannot activate (e.g. missing `needs` or load error). When every paragraph hash
matches in the same order, the `--with` plugins and their table definitions and
descriptions have not changed, no items were dropped or paragraphs left unused, and
validation passes, `covel create` skips calling the organize model and goes straight
to translating rules and effects. Plugin table types are stored as full names
(`pkg#type`) in the record and `items.yaml`. Unsettled rejected items, questions and suggestions
persist in `unsettled` inside `idea.record.yaml` (with monotonic `!n` keys for
entries without a valid `id`, keeping all original cited paragraphs intact) until
fixed, explicitly removed, or every cited paragraph vanishes, while `paragraphHashes`
stays complete so deletions, reorders, and retries are all detected cleanly.
Untouched surviving items whose source quotes remain and were neither resubmitted nor
removed are never dropped. If one of them still has an error on the final `done`,
this run's changes conflict with it: the run fails, nothing is written and the
previous package stays playable. The exception is a row that no longer fits an
updated plugin table: it stays in `items` as material and recovers automatically
when switching back without re-running the model when nothing else changed. Unusable plugin table rows are listed by their disk names (tagged with `id`
on duplicates) in one combined notice. Do not edit the generated
`package.yaml`, `items.yaml`, `idea.record.yaml` or `covel.lock.yaml` by hand; if
`package.yaml` or `items.yaml` was changed outside the tool, `covel create` stops
unless you pass `--overwrite`.

## When something is wrong

One broken item is skipped, and the report names its file, line, item and field.
The rest of the package still works. `covel check <folder>` lists every problem
(including a notice when public text mentions a secret item's name — for a public item
whose type has an event list, steps after the first are hidden until reached, so only
step 1, the item's name, text, effect fields and other public fields are checked);
with `--allow-code` it also loads `code/index.js` and checks what that exports.
