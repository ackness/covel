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

|                                                                            | World         | Plugin                                                                             |
| -------------------------------------------------------------------------- | ------------- | ---------------------------------------------------------------------------------- |
| `start`, the item the game opens with                                      | required      | no                                                                                 |
| `needs: [mist-harbor]`; inactive while one of them is missing              | no            | yes                                                                                |
| `suggests`                                                                 | yes           | yes                                                                                |
| Notes, characters, places, things, states, playbooks, triggers             | yes           | yes                                                                                |
| Filling in the types of plugins, with sentences                            | yes           | yes                                                                                |
| `type`, `view`, `runtime`, `code/`; `each`, `apply`, `notice` in a trigger | no            | yes                                                                                |
| What its triggers and effects read and change                              | its own items | its own, and non-secret items of `needs` (locked ones too, once the player agrees) |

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
`covel play` takes the world's only `playable` character, and asks when there are
several (`--as <name>` picks one).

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

| Type        | Purpose                                                                                                                                                                                                            |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `note`      | Setting, places, factions, advice for the host. `always: true` keeps it in front of the host every turn; keep those short                                                                                          |
| `character` | A person. `playable: true` offers the character to players, `at: pier` says where they are at the start, `acts` lets them think and speak as an isolated agent. Any other fields you like are for the host to read |
| `place`     | Somewhere people and things can be. Any other fields you like are for the host to read                                                                                                                             |
| `thing`     | Something that can be had, given and used up                                                                                                                                                                       |
| `state`     | Something that changes during play                                                                                                                                                                                 |
| `playbook`  | How to run a kind of scene. The host sees `summary` and reads `text` when it fits                                                                                                                                  |
| `trigger`   | Something that must happen, when a condition is met or an event took place                                                                                                                                         |
| `rule`      | What happens, in plain sentences. They become triggers once you have confirmed them                                                                                                                                |
| `type`      | Defines a new type for others to fill in                                                                                                                                                                           |
| `view`      | A panel for the player that lists the items of a type, with a button if you like                                                                                                                                   |
| `runtime`   | A plugin function wired to a named export in `code/index.js` (`call`, `player`, `after`, or `check`)                                                                                                               |

**A type nobody defines is fine.** The item is material the host can find and
read. When a package that defines the type is active, matching items are checked
against it. An item that does not fit stays readable material, with a notice.

**The story calls the player's character "you".** To have it told another way, or
longer, or in another style, say so in a `note` with `always: true`.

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
where the character they play is. The host and the keeper record who goes where;
after a story, the place where it leaves them counts.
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
  that holds. Both also know which events only wait for the player to be in a
  certain place. The host can report the move and the event in one reply.
  Events that can happen here count first. The kernel then records as many
  moves as it takes to let the other events happen, in the order given.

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
| `{ tell: 你决定留下来。, to: xiao-man }`               | privately tells one of this package's `acts` characters; does not become narration for the host                             |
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
  away: `reveal`, `end`, and a secret thing for the player. So does an event in a
  place that only the story has brought the player to. Of an event, the host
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
  separate one. So no reward is given twice. When the story hands such things over
  anyway, the keeper records nothing of that exchange, in no other amount either, and
  the host hears of it in the next turn.
- What an effect on a `secret` item did is told to the host alone. The story is not
  asked to bring it in.
- When something is short, players, plugins and the story learn who lacks what only if
  everything and everybody in that exchange was public before it. The host also learns it
  of a transfer it tried itself.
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

A panel for the player with the items of one type that are not secret, or the
elements of one of this package's own public `list` states. `list` names a type
of this package or of one in `needs`, or a plain public `list` state of this
package (a list-state view cannot have a `button`). `show` takes `name`, `text`
and fields of the type (or element fields of the list state), in the order in
which they appear. Of a list of events, the player sees the ones that have
happened, the next one, and how many are left after it.

`button` lets the player either set off an `effect` field (`apply: <field>`) or
run an `at: player` function of this package (`run: <runtime id>`). Neither asks
a model. Both wait until the last turn is recorded, count as part of that turn
and are undone with it; the next story tells of their transfers and `tell`
messages. For `apply`, the player sees whether it works now and, if not, why;
for `run`, displaying the panel never dry-runs the function and only checks that
the last turn is settled. How a panel looks is up to the app, and a view holds
no script.

### Characters who think for themselves (`acts`)

Give a `character` an `acts` paragraph to have an isolated agent play that person:

```yaml
type: character
id: zhou
name: 岑舟
text: 巡检，正在追查失物，怕冤枉人。
acts: 听完新消息，自己决定追问、核查还是放行。只说你当面会说的话。
```

**Who sees what.**

- **The character's agent** sees only its own `name`, `text`, and `acts`; what rules
  privately told it (`tell … to`); the player's spoken words it heard or overheard
  (with speaker and turn number); and its own previous replies. It has no tools and
  sees no states, things, stories, summaries, secrets, or other characters.
- **`acts` and private `tell … to` content** go only to that character and the host —
  never to `GameView`, `covel play` output, pre-enable consent text, the keeper, the
  judge, or plugin functions and agents (`heard` and `said` are not delivered to `after`).
- **Spoken lines and replies:** an app can pass `PlayerAction.speech` (`{ words, to? }[]`);
  when omitted (including in `covel play`), the kernel extracts outermost quoted spans
  (`「」`, `『』`, `“”`, `"…"`) and lets the host decide during `settle` which lines were
  actually spoken aloud and to whom (so thoughts in quotes stay private). When the player
  quoted nothing they said aloud, the host passes on what was said by copying phrases from the
  action with `speak`; the kernel refuses any that are not in the action in that order. The host may
  copy a few words too many; quotes leave no doubt. Characters run after the
  first valid `settle` (or immediately before the host when nothing needs settling and all
  recipients are fixed), concurrently, at most once per character and 4 character calls per
  turn (`actsMs`, default 60 s). A character revealed during the turn hears the words as
  soon as the host settles whom they were for. Their replies are dialogue only — never instructions or
  state writes — and appear as their own paragraph in `covel play`. Characters who are
  still secret, player-controlled characters, and characters created during play (`session` or `mine`)
  cannot run with `acts`.

**When to write `acts`.** Write `acts` only for characters whose decisions genuinely
depend on _not_ knowing what the player hid — an investigator, rival, witness, or
someone the player can lie to. Leave ordinary characters without `acts` so the host plays
them directly at no extra model cost.

**When to write a rule with `tell … to`.** Because an `acts` character never sees states,
things, or stories, write a `rule` (or `trigger`) with `{ tell: ..., to: <character> }`
whenever a state change, handover, or off-screen event should privately inform that
character (for example: once trust is high enough, they decide to stay). `to` can only
target an `acts` character of the same package (never `mine`), fires atomically with the
rule's other actions, and is already known in the same turn when settled before the
character replies.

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
- A plugin runtime also asks before the package activates when its `writes`
  includes `thing` or a type, when it is `at: check` with `on: give`, or when it
  calls a model (`agent` or `asks`). Function runtimes that only read, create
  items, or check or write their own package's states need no consent. Each entry is
  generated in plain language from the runtime's declarations (never its
  `description`), stating when it runs, what it writes, creates, or blocks, what
  it reads (calling out `story` separately), and how many extra model calls it
  may make per turn (including any `asks` of an agent's `tools`, and the game's
  host-call limit for `call` agents), with secrets redacted. Its key hashes
  `at`, `when`, `on`, `read`, `writes`, `creates`, `asks`, whether it is an agent, the
  effect fields of any type in `writes`, and the full names and keys of its
  `tools` (consent-requiring `tools` also have their own entries), so editing
  prompts, `description`, or code does not ask again. When several installed
  plugins check transfers or write the same public state or thing, the manifest
  adds a reminder note that stays out of the key, so adding or removing another
  plugin does not invalidate prior consent.
- A plugin with `acts` characters also asks before activating (one entry per
  package stating how many characters run as independent agents — only "some" when
  one of them is secret — up to 4 extra
  model calls per turn, and possibly one extra settle call; keyed by those
  character refs so editing `acts` prose does not ask again). World-owned
  `acts` characters need no consent and are noted once when a new game opens.
  Private `tell … to` actions appear in consent text only as "privately tells
  X something" (with secret targets redacted, and any world rule containing one
  hiding its original sentence when replaced), while their full text and target
  enter the consent key so edits still re-ask.
- Adding or agreeing to an extension mid-game takes effect from the next story:
  new characters, places, things, rules and panels appear in `view()` once that
  story records them in the log.

**What stays after uninstall.** Characters, places and things an extension
brought into a game remain in that game after the package is removed, with
their first-seen starting place and opening stock fixed (so reinstalling an
edited package does not shift counts), their locks removed, and any `acts`
dropped (the host plays them instead; prior `heard`/`said` stay in the log if
the package is reinstalled) while secrets stay secret. If a reinstalled package reuses an existing `brought` ID with a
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

In `covel play`, a player can add to the current game with one sentence. World
and plugin files are never touched.

- `/add <sentence>` has the host model write the new items and translate any
  rules, tries them in the current game, then lists in plain language what will
  be added and changed: conditions, how often, actions, custom fields the host
  sees, and `always`. Nothing is saved until the player says yes (`y`, or
  `--agree mine` with `--say`); that one yes covers everything on the list. If
  something cannot work in this game, it says so instead of asking.
- It can add items, rules, and rows for the tables of active plugins. It cannot
  change existing items, reuse an ID this game has used (removed ones too), or
  write `code/`, `type`, `view`, or `each`. Changing something means removing
  that addition and asking again.
- The writing model only sees what the player can see: public items (quests up
  to the current step), public states and earlier additions; never secrets or
  what the host improvised. Referring to a secret item fails exactly like an
  unknown one. A new name that happens to match a secret is accepted as is.
- Additions apply from the next story, whose host is told once what was added. A
  rule is mentioned only if all of it works. `/undo` takes additions back too.
- `/added` lists additions with their numbers. `/remove <n>` takes one out,
  unless another addition refers to something in it, which is then named.
  People, places and things already in play stay, as after an uninstall. A rule
  it replaced goes back to the world's own.
- `/export <dir>` writes the additions as an ordinary extension: `package.yaml`,
  `items.yaml` and `covel.lock.yaml`, named after the directory. The player's
  sentences and the numbers are left out. It refuses an existing directory, a
  package ID this game has seen, a file over 1 MB, and anything that would work
  differently in a fresh game.

The additions form one package with the reserved ID `mine`. In code,
`proposeAddition` returns the list and `agreeAddition` accepts only the last one
that game instance showed. An altered or older proposal, or one from before a
reopen, is `invalid`: ask again. If the game moved on meanwhile (a turn, an
undo), the answer is `stale` with a new list. If another extension replaces the
same rule, the answer is `conflict` with the choices; pass the same proposal
again with `replacing`.

## Runtimes

For two examples to copy, start with [PLUGIN-GUIDE.md](PLUGIN-GUIDE.md).

A plugin adds behavior with `type: runtime` items. Each runtime is written in
one of two ways: a JavaScript **function** (`function` naming an export in
`code/index.js`, for exact calculation) or an **agent** (`agent` holding a
prompt, with no `code/` folder, for judgment and prose). Both are the same
mechanism: who runs them (`at`), field shorthand (`input` and `output`),
permissions (`read`, `writes`, `creates`), immediate trigger chaining on every
write, `notice`/`tell` delivery, per-turn `call` deduplication, and atomic
rollback on failure all work the same way.

Only plugins can define `runtime` items; `secret: true` and `about` are errors,
and `function` and `agent` are mutually exclusive.

- **Permissions (`read`, `writes`, `creates`)**: using anything undeclared
  fails and names the field to add. A declared target that cannot be seen
  (hidden secret or absent) reads as `undefined` (or is omitted) without
  revealing whether it exists.
  - `read`: public kernel kinds (`character` with live `at`, `place`, `thing`
    with live `stock`, `note`, `state`, `story`), types of this package or
    `needs`, or individual items and states of this package or `needs`. Public
    states of this package can be read without declaring them; **a secret item
    or state of this package must be named explicitly in `read` (or in `writes`
    for an own secret state)**. Other packages' secrets are never visible. Bare
    kind names (`thing`, `state`, …) always mean the kind; use `package#id` for
    an item or state with that ID.
  - `writes`: own states, `thing`, or (functions only) types of this package or
    `needs` (for `ctx.apply`). States of other packages can never be written,
    locked or not. Bare `thing` means transfers; use `package#thing` for a
    state with that ID. For `thing`: functions may transfer own things and
    other packages' public unlocked things (`from: none` only for own things);
    agents have no direct transfer tool, and `writes: [thing]` only allows
    creating things with `stock` and using **public unlocked** things in
    dynamic rewards (never `by: owner`, even their own — checked at creation
    and execution).
  - `creates` (`call`, `player`, `after`): built-in kinds (`character`,
    `place`, `thing`, `note`) and types of this package or `needs`. Creates
    `session` items (never in `mine` or exports) without `acts`, `secret`, or
    `by`, rejecting duplicate IDs including frozen ones. Creating a `thing`
    with `stock` requires `writes: [thing]`, creates an empty-stock thing, and
    distributes all shares atomically through `on: give` checks (like the
    host's `create` tool); any refusal leaves no item so the ID stays free.
    Custom typed items take effect in the same turn (steps are judged/settled,
    panels show them); effect fields take `{ do: [...] }` with only `give`,
    `set`, and `add`, checked at creation and execution against the creator
    runtime's `writes` (never inheriting extension privileges), running at most
    once, and described to players in plain language from current definitions
    with secrets redacted. Dynamic typed items freeze whenever their creator
    runtime, required permissions, or defining type's package is inactive, or
    the type changes so they no longer fit or a filled field changes meaning
    (hidden from panels, judging, lookups, and `apply`, with IDs reserved), and
    resume once restored; built-in kinds never freeze.
- **Results, chaining, and failure**: if a runtime returns a JSON object, a
  non-empty string `notice` is shown to the player and a non-empty string
  `tell` is delivered to the host on the next turn. Every successful write
  (`change`, `give`, `apply`, `create`) immediately runs condition triggers
  whose `when` became true inside the runtime's draft. On error or timeout, all
  writes, creates, notices, tells, chained triggers, nested tool calls, `call`
  records, and `delivered` marks roll back as a whole; only author problems and
  `asked` judge records stay. The host only learns that it failed, while the
  author sees the error.

### When a runtime runs (`at`)

| `at`     | Who runs it                                                              | Allowed fields                                                                                                               |
| -------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `call`   | The host, as a tool (or an agent of this package via `tools`) (default)  | `description` (required), `function` or `agent`, `input`, `read`, `writes`, `creates`, `asks` (fn), `tools`/`output` (agent) |
| `player` | A panel button `button: { text, run: <runtime id> }` (invisible to host) | `description`, `function`, `read`, `writes`, `creates`                                                                       |
| `after`  | The kernel, after the keeper if the optional condition holds             | `when`, `description`, `function` or `agent`, `read`, `writes`, `creates`, `asks` (fn), `tools`/`output` (agent)             |
| `check`  | The kernel, before a transfer (`on: give`) or a change to an own state   | `description`, `function`, `on` (required)                                                                                   |

- **`call`** (default): requires a non-empty `description` and receives
  declared `input`. The same `call` runtime with the same input runs at most
  once per turn, checked against the current draft and log `call` records (no
  separate cache, so rolled-back calls are not remembered); repeats return the
  previous output without resending `notice` or `tell`. Give `call` runtimes an
  input, such as `action`, that tells two attempts apart.
- **`player`**: function only, never exposed to the host and never allowed to
  call a model (`asks` is disallowed). Receives `{ item }` (a YAML-shaped copy
  of the row's item). Displaying a panel never dry-runs it. Check preconditions
  before writing so a normal refusal returns `{ notice: "..." }` without
  mutating state; throw if a partial write must roll back completely (writing
  zero bytes to the log).
- **`after`** runs once per turn after the keeper and before `every-turn`
  triggers (skipped on summary-only catch-up turns). With `when`, it runs each
  turn the condition is true. The kernel checks it just before running the
  function or agent, using the same [conditions](#trigger) and names as a trigger
  in this package. It can check its own secrets and public items in `needs`
  without granting the runtime access to them. A false or unknown result leaves
  undelivered steps for the next run. Depended-on packages
  (`needs`) run first, peers and mutual-dependency cycles by package ID, then
  authored order within each package. Each runs in its own draft with its own
  timeout, unaffected by keeper timeouts; failure drops only its own writes.
  Receives undelivered step completions (`{ item, left }`, in log order) — as
  `{ events }` in a function's input, or under `# Events` for an agent — for
  types in `read` whose items are currently public and whose stories were
  written while this package was active; secret items deliver their completed
  steps together once revealed. Non-empty deliveries write `delivered`
  atomically with the runtime's writes (and roll back on failure or undo);
  empty deliveries write nothing. Transfers made by an `after` or `player`
  runtime after the story are narrated by the host next turn and are not
  recorded a second time by the host or the keeper.
- **`check`**: synchronous function with no `ctx`. Any `check` that cannot be
  built (bad `on`, `brought` ID collision on the check or its `on` state,
  missing `code/`, or missing/non-function export) keeps the whole plugin and
  packages that `needs` it inactive so nothing it meant to block slips through;
  so does an error in any plugin file containing `check` (including unknown
  `package.yaml` fields whose value contains `check`). Matching checks run in
  fixed ref order against the same before/after snapshot, stopping at the first
  refusal. Returning `undefined` allows; a non-empty string refuses with that
  reason; anything else (empty string, non-string, Promise) or throwing refuses
  and reports an author error.
  - **`on: <state>`** (own state): `{ state, key, path, before, after }` (`why`
    omitted; `key` omitted when the character is hidden from the state's
    package). When either the state or the affected character is secret,
    everyone receives only a generic refusal.
  - **`on: give`**: runs before any item transfer (triggers, effects, buttons,
    host, keeper, functions, and creating a `thing` with stock; opening `stock`
    is exempt), once per affected person with `{ who, before, after }` covering
    net inventory before and after the batch (`who` is `"player"` or a public
    character ref, with the played character folded into `"player"`, omitted
    for secret characters; places and `"none"` are unchecked). Lists hold
    YAML-shaped copies with `count`; items secret before the transfer, or
    before the rule or effect it belongs to, are excluded from both lists even
    if that would reveal them. The refusal reason is returned verbatim (and
    shown on panel buttons under `refused`) only when all affected people are
    public; otherwise everyone receives only the generic refusal. Refused
    triggers and effects keep their opportunity/reward intact like shortfalls.
    In the keeper, all `gives` of one `record` call commit as one atomic
    exchange (leaving out what another actor already moved); `check`-refused
    changes or batches are dismissed without retry and told to the host next
    turn. Separate `record` calls in one reply are separate exchanges even at
    the same price; only an exact entry-for-entry same-order repeat is dropped.
    A correctable refused exchange gets a number and stays unrecorded until
    corrected once as a whole under `exchanges` (other `gives` count only in
    the first reply); an unresolved number is reported to the author.

### Function runtimes (`function`)

Export each function by name from `code/index.js` (default exports are not
supported). When a named export is missing or is not a function, that runtime
is skipped and the rest of the package works (except `at: check`, above); extra
unused exports produce a notice. Code is plain JavaScript importing nothing
outside `code/`; keep game state in states, not module variables (shared by all
games, gone after a restart, untouched by undo).

```yaml
items:
  - type: state
    id: rolls
    value: { turn: 0, points: [], total: 0 }
    fields:
      turn: { kind: number, min: 0 }
      points: { kind: list }
      total: { kind: number, min: 0 }
    by: owner
  - type: runtime
    id: check
    description: Decide an uncertain action by dice. Call it before telling the outcome.
    at: call # call (default) | player | after | check
    function: check # named export in code/index.js
    input:
      action: text
      bonus: { kind: number, min: -5, max: 5, optional: true }
    writes: [rolls]
```

```js
export function check({ bonus = 0 }, ctx) {
  const roll = ctx.random(20) + bonus;
  const prev = ctx.get("rolls") ?? { turn: 0, points: [], total: 0 };
  const points = prev.turn === ctx.turn ? [...prev.points, roll] : [roll];
  ctx.change({
    state: "rolls",
    set: { turn: ctx.turn, points, total: prev.total + 1 },
    why: `rolled ${roll}`,
  });
  return { roll, success: roll >= 12 };
}
```

`call`, `player`, and `after` receive `(input, ctx)` and return any JSON value
verbatim. Time limit is `codeMs` (20 seconds by default), checked via
`AbortSignal` and elapsed wall-clock time on return (including return
conversion). `ctx` closes when the function returns or settles:

| `ctx`                    | Meaning                                                                                                                                                                                                         |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `random(sides)`          | Whole number from 1 to `sides`. The only source of chance                                                                                                                                                       |
| `get("health[mara].hp")` | Current value (`null` while empty, `undefined` when declared but absent/hidden). Throws when undeclared                                                                                                         |
| `change({...})`          | `{ state, why }` and one of `set`, `add`, `push`, `remove`. Returns the new whole value, throws when undeclared or refused (`add` clamps to `min`/`max`; `set` outside refuses; `remove` matches value/id/name) |
| `item("mara")`           | YAML-shaped copy of one item (`{ ref, id, type, name, text, ... }`, author fields at top level, live `at`/`stock`/`value`/`left` (open steps), kernel fields win on collision). Throws when undeclared          |
| `items("character")`     | YAML-shaped copies of all visible items of one kind or type. Throws when undeclared                                                                                                                             |
| `held("player")`         | YAML-shaped copies of all visible things held by `"player"`, a character, or a place, each with `count`. Requires `read: [thing]`                                                                               |
| `give(gives, why)`       | Transfers one atomic batch `[{ thing, from, to, count? }]`; returns `undefined` or a refusal reason string. Requires `writes: [thing]`                                                                          |
| `apply(item, field)`     | Runs a confirmed effect field of an item whose type is in `writes`, using the item's authoring package permissions. Returns `undefined` or a secret-safe refusal string                                         |
| `create(item)`           | Creates one `session` item declared in `creates` and returns its ref; throws on error, duplicate ID, or refused `stock` check                                                                                   |
| `ask({...})`             | Closed judge question strictly about `about` (`{ question, about }`, optional `options` of 2–20 choices or integer `scale: [min, max]` of 2–20 values). Returns answer or `null`; throws when `asks` undeclared |
| `story`                  | `{ turn, actions, text, earlier, now }`: latest story, earlier summaries (`after` sees this turn's story) and what players do right now (`call`); `undefined` before the first story. Requires `read: [story]`  |
| `turn`, `signal`         | Current turn number; `AbortSignal` for long work                                                                                                                                                                |

**`ctx.ask`** (`asks`: positive whole number, `call` and `after` functions
only) calls the game's judge model (`DecisionModel` or LLM) with only
`question` and `about`, with no story or secrets. Extra fields throw and cost
nothing. Uncertainty, refusals, invalid or conflicting answers, model errors,
and reaching the per-turn `asks` limit return `null` (reaching the limit also
reports an author notice). Quota is spent per runtime per turn before sending,
so concurrent and rolled-back runs count. Each query is logged as `asked`
(`null` when the function ended before the answer came); any decision-model
probability stays in the log and is never returned.

An `at: player` button example:

```js
export function claim({ item }, ctx) {
  const err = ctx.apply(item.ref, "reward");
  if (err) return { notice: err };
  return { notice: `已领取「${item.name}」的奖励` };
}
```

### Agent runtimes (`agent`)

A `call` or `after` runtime can use `agent: <prompt>` instead of `function` —
no `code/` folder is required:

```yaml
kind: plugin
id: covel/personal-story
needs: [covel/quests]
items:
  - { type: state, id: pending, value: false, by: owner, secret: true }
  - type: trigger
    id: worth-following
    event: The player makes a promise or a choice that affects someone else.
    do: [{ set: { pending: true } }]
  - type: runtime
    id: weave
    at: after
    when: { pending: true }
    agent: |
      Read this turn's story. Use create to write one personal quest that follows
      a promise of the player or someone they care about. Keep it separate from
      the main story and never write about the same thing twice. Quests whose ref
      starts with session# are the personal ones; leave at most two of them
      unfinished (`left` is above 0). Reward only with public unlocked things.
      Tell the host in one sentence who or what reminds the player of it, and where
      it starts. If there is no good lead, create nothing and leave tell out.
    read: [story, character, place, thing, state, "covel/quests#quest"]
    creates: ["covel/quests#quest"]
    writes: [thing]
    output:
      tell: { kind: text, optional: true }
  - type: trigger
    id: clear-pending
    when: { pending: true }
    repeat: every-turn
    do: [{ set: { pending: false } }]
```

The host or judge spots the event. The last trigger clears the flag even if
`weave` failed, so each event gets one attempt.

Without `when`, an `after` agent runs every turn. Add this one to the `items`
above to tell the player how someone reacted to a finished quest step.

```yaml
- type: runtime
  id: echo
  at: after
  agent: |
    If one of the events matters to somebody the player knows, write one sentence
    about how they take it. Otherwise leave notice out.
  read: [character, "covel/quests#quest"]
  output:
    notice: { kind: text, optional: true }
```

- **`output`** lists the fields of the result, written like `input`. The agent
  hands them in with the `answer` tool; without `output` its last reply is the
  result. As with functions, `notice` goes to the player and `tell` to the host.
- **`tools`** lists bare IDs of own `at: call` functions the agent may use, each
  with that function's own permissions. Anything else there disables the agent.
  Types in `writes` and `asks` are errors: leave those to a function in `tools`.
- **What it sees**: everything in `read` and the states in `writes`, one whole
  entry per line, up to 8,000 characters for each kind; what does not fit is
  counted, not cut in half. It cannot look anything else up. A `call` agent
  refuses an `input` over 8,000 characters. Events that do not fit an `after`
  agent wait for its next run.
- **What it can do**: `writes` states and `creates` give it the `change` and
  `create` tools. A refusal says why, and it may try again. States it may not
  know of are refused like ones that do not exist.
- **Secrets**: own secrets named in `read` or `writes` are marked for it. What it
  copies from them is refused wherever players would read it, also through one of
  its `tools` or after it has changed the state, and the author gets a notice. What counts is a name, a ref, the
  whole text, field or value, a sentence, a quote, and what stands between two
  punctuation marks if it is three words or longer (five characters where words
  are not spaced; commas do not part). Case, punctuation and simple markup make no
  difference. For a secret state only the value and description count, not its
  name. This stops careless copies, not every leak: numbers, very short values,
  one of a field's or state's `options`, one word or half a sentence out of a text
  and paraphrases get through. Do not
  give an agent a secret it does not need, and keep a password in a field or
  state of its own.
- **Consent**: a package with an agent stays off until the player agrees, see
  [What players are asked](#extensions-of-a-world).
- **Limits**: 6 model calls on the host model and `settleMs` for the whole run.
  Calls of a `call` agent count towards the host's. If it runs out or fails,
  nothing it did is kept, and an `after` agent gets the same events on its next run.

## covel create

To build a world, an extension of a world, or a general plugin without learning
YAML, put a folder with a single `idea.md` and write in plain language — notes,
headings, bullets, rough scenes, even things you have not decided yet. Three
minimal examples:

```text
World:     "The night ferry opens on the quay; Aning keeps quiet about the drowned pilot until shown the harbour seal."
           -> covel create ./ferry --model main
           -> standalone world (kind: world, start: quay; Aning gets `acts` and a secret private-tell rule)

Extension: "In Mist Harbor, returning the lamp pays 2 coins instead of the cellar key."
           -> covel create ./lamp-coins --with ./mist-harbor --model main
           -> extension (kind: plugin, needs: [mist-harbor]; replaces the world rule once confirmed)

Plugin:    "Bounties for any world: each names a deed and a pay, paid once when done, shown on a board."
           -> covel create ./bounties --model main
           -> general plugin (kind: plugin; defines a `type`, a `view`, and a per-table `rule` translated to `each`)
```

```bash
covel create <dir> --model <slot> [--with <world-or-plugin-dir>]... [--allow-code]
covel create <dir> [--allow-code] # review the checklist without calling a model
```

`covel create` classifies the document as a **world**, an **extension** of one
world, or a general **plugin**, states its reason on the first line of the
checklist, and runs one flow for all three:

- **Worlds** require a `start` item (or a required question about it), cannot
  define `type`, `view`, or `runtime`, and stop if another world is passed with
  `--with`.
- **Extensions** write `kind: plugin`, `needs: [<world>]`, and `description`.
  At most one world may be passed with `--with`; an extension document without
  one stops with the reason and the `--with <world-dir>` flag to add, writing
  nothing. The model sees the `--with` world's items (full `world#id` names,
  states, starting stock, `[secret]` items, and replaceable public rule
  sentences), but nothing players or the host may read can name the world's
  secrets or repeat their text: names, texts, rules, buttons, table and panel
  columns, runtime descriptions and inputs/outputs, and the prompts of
  characters and agents. The same goes for a general plugin that is organized
  next to a world.
- **General plugins** write `kind: plugin` and `description` without `needs` or
  `start`, and may only reference their own items (any reference to a `--with`
  world is rejected).
- **Choosing mechanisms:** the model picks in order from simplest to strongest:
  (1) core items and `rule` sentences, (2) rows filling an active `--with`
  plugin's table, (3) `type` (new table, with author instructions and an
  example) and `view` (player panel), (4) `runtime` with `agent` (prompt),
  (5) only when `--allow-code` is passed, `runtime` with `function` backed by a
  single self-contained `code/index.js` (no imports or `require`). Each `type`,
  `view`, and `runtime` carries a `because` explanation kept in
  `idea.record.yaml` (never written to `package.yaml`) and shown verbatim in the
  checklist. `trigger` and `playbook` stay disallowed — per-table rules are
  written as `rule` sentences and translated to `each` triggers (firing once per
  item) awaiting confirmation. Without `--allow-code`, `code` is absent from the
  draft tool and `function`/`at: check`/`at: player` runtimes are rejected,
  naming available official coded plugins (or suggesting `--allow-code`).
- **Runnable examples (`examples`):** a package in which something can happen
  (a table with event or effect fields, a panel button, or a function
  `runtime`) must include at least 2 runnable `examples` (kept in
  `idea.record.yaml`, never written to `package.yaml`), including at least one
  step expected not to succeed (`refused: true` or a top-level `not` in `then`).
  General plugins provide synthetic `items` per example; worlds and extensions
  run directly against their world. Before saving, `covel create` translates any
  pending rules (saved unconfirmed to `covel.lock.yaml` so they are never
  translated twice and never auto-confirmed), runs every example through the
  real engine (`openGame`, `random: () => 0`, silent judge, in-memory store),
  sends mismatches back to the model up to 3 retries (failing without writing on
  the 3rd retry), and shows the live plain-language step results in the
  checklist on every view (skipping execution of `code/index.js` unless
  `--allow-code` is passed).
- **Coded packages (`--allow-code`):** `--allow-code` lets the model write
  `code/index.js` and lets `covel create` execute it on this computer without a
  sandbox. Re-organizing a package that already has code (in `idea.record.yaml`
  or `code/index.js`) without `--allow-code` stops before calling the model
  (viewing the checklist, answering/choosing without `--model`, and unchanged
  documents still work). The checklist marks coded packages on the
  first line with a no-sandbox warning and includes `--allow-code` in next-step
  commands. `code/index.js` is also checked against other packages' secrets
  (excluding `#ref` references; own secrets are allowed). Hand edits to
  `code/index.js` merge as one whole-file unit alongside `package.yaml`
  (recorded inside `was` in `idea.record.yaml`, with `--keep`/`--drop` conflict
  resolution and crash-safe ordering); removing the last function runtime clears
  `code` and deletes `code/index.js` once no hand-edited or author-owned
  function runtime remains (or reports a conflict if `code/index.js` was
  hand-edited), and live examples re-run against the disk `code/index.js`
  whenever `--allow-code` is passed.
- **Characters with `acts`:** characters whose thoughts, withholding, or
  independent decisions are described get `acts` (checked against secret item
  names and noted in the checklist for extra model calls); ordinary characters
  do not, and `acts` is never suggested unprompted.

`covel create` lists what it extracted beside your original lines, asks about
unclear or missing points, and offers optional suggestions separately. In a
terminal it walks through each conflict, question (Enter accepts the
suggestion), and suggestion (Enter drops it), appends your choices to the end of
`idea.md`, organizes again, and translates rules and effects for you to confirm.
Outside a terminal, apply choices with:

```bash
covel create <dir> --model <slot> --keep 1,3 --drop 2 --answer "4=on the second floor" --defaults
```

`--answer` also edits a suggestion before keeping it; `--defaults` accepts the
suggested answer for every unanswered question. Next steps follow the package
kind (`covel play <dir>` for a world, `covel play <world> --with <dir>` for an
extension or plugin).

Every answer is written into `idea.md` as soon as you give it. Ctrl+C stops at once,
and the next run goes on with what is still open.

`idea.md` stays the source. Edit it and run the same command again whenever you
like. An item whose lines are still there keeps its name and content, and the
package's `kind` stays fixed while the document has not changed; if editing the
document causes the model to reclassify `kind`, it merges as a header change and
the checklist's first line announces the new kind. When neither the document nor
a `--with` package changed, nothing that is already in the package changes. Keep
passing the same `--with` packages; to drop one, copy `idea.md` alone into an
empty folder. A `--with` package that cannot activate (a missing `needs`, an
error) stops the command before it writes anything.

The package is one generated file, `package.yaml`. It is replaced as a whole and
only by a package that can be read without errors, so a run that fails or is cut
off leaves the previous package intact. After a change, all rules and effects
wait for you to confirm them again.

What could not be taken is listed with the reason, until a later run gets it right or
the lines it came from are gone. When it was a change to an item, the item stays as it
was until then. Rows that no longer fit the table of an updated
plugin stay in the package as material and work again once they fit.

You can edit `package.yaml` by hand — hand edits are merged field by field on
later runs instead of overwritten, for worlds, extensions, and plugins alike.
For example:

```text
1. Edit the lamp's `stock` to `{ pier: 1 }` in `package.yaml`, and change the
   lamp's description in `idea.md`: `covel create` keeps `{ pier: 1 }` and
   updates the description.
2. Move the lamp in `idea.md` to the market as well: `covel create` leaves
   `package.yaml` untouched and asks in plain words under the same numbering
   (`#1 Fog Lamp's location: document says "Market x1", package was hand-edited to "Pier x1".`).
3. Run `covel create <dir> --keep 1` to keep the hand edit or `--drop 1` to use
   the document (no `--model` needed); `package.yaml` updates once all conflicts
   are chosen. Answers to questions get into it when you organize again.
```

- Top-level fields of `package.yaml` (header, items, and `rule` entries — keyed
  by `part`: `""` for the header, item `id`, or `rule: <sentence>` ignoring
  extra whitespace) merge one by one; hand-added entries stay, hand-deleted
  entries stay deleted while the document leaves them alone, and hand-edited
  entries are marked in the checklist. When only `package.yaml` changed and
  `idea.md` did not, `covel create` skips the model and leaves `package.yaml`
  byte-for-byte untouched. If that edit brings a waiting package in line with
  the document, its rules have to be confirmed again.
- Conflicts are recorded by `{ number, part, field? }` and share numbering with
  questions and suggestions. `--answer` is rejected for conflicts, `--defaults`
  skips them (neither side is default), and in a terminal each conflict is asked
  one by one.
- Comments in `package.yaml` are not preserved when `package.yaml` is rewritten;
  you are warned right before a rewrite that drops them. Do not edit
  `idea.record.yaml` or `covel.lock.yaml` by hand. A broken `package.yaml`, a
  `package.yaml` with another `id` or a `kind` changed by hand, or a pre-existing `package.yaml` without
  `idea.record.yaml` stops before writing unless you pass `--overwrite` (which
  discards hand edits and regenerates from `idea.md`).
- Other package files in the folder (such as `more.yaml` or `.md` item files)
  belong to the author: `covel create` shows their items to the model (whose IDs
  cannot be reused), validates the merged `package.yaml` together with them
  before writing, and never modifies them. When they do not fit together,
  or only together show the player a secret, `package.yaml` stays as it is and the
  offending items are named; fix the part
  written by hand and run the command again. What was organized is kept, so no model
  is asked again.

One command works on a folder at a time. Another one waits a few seconds and then says
so; `covel rules --confirm` does not wait at all, because the numbers may change:
list the rules again first.

## When something is wrong

One broken item is skipped, and the report names its file, line, item and field.
The rest of the package still works. `covel check <folder>` lists every problem
(including a notice when public text mentions a secret item's name or repeats its
whole text — for a public item whose type has an event list, steps after the first are hidden until reached, so only
step 1, the item's name, text, effect fields and other public fields are checked);
with `--allow-code` it also loads `code/index.js` and checks what that exports.
Secrets of the packages in `needs` count like the package's own when both are
given, and `code/index.js` is checked as public text against those foreign
secrets (excluding `#ref` references; own secrets are not flagged). The prompt
of an agent may name an own secret item (except a secret
state's display name, which the runtime does not block) or repeat its text only
when its `read` or `writes` explicitly names that item.
