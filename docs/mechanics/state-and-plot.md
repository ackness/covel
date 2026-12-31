# Sheet, Plot & Time

This guide covers the three core state-tracking plugins: `official.sheet` (numbers, stages, affinity, and world rules), `official.plot` (quests, main-line stages, secrets, choices, rewards, and deadlines), and `official.time` (calendars and automatic turn pacing).

## Numbers, stages, health & world rules (`official.sheet`)

Use `official.sheet` whenever a number or stage changes based on story judgement. Each entry needs a unique `id`, display `name`, starting value `start`, and a clear `rule` stating **both trigger and amount** for the bookkeeper.

```json
{
  "official.sheet": {
    "rules": [
      {
        "id": "decree",
        "name": "Tide-Seal Decree",
        "category": "Law",
        "text": "Unpermitted entry below the pier gate is forbidden."
      }
    ],
    "values": [
      { "id": "hp", "name": "Health", "min": 0, "max": 20, "start": 20, "health": true, "rule": "Changes only in fights or healing." },
      { "id": "trust", "name": "Harbor Trust", "min": 0, "max": 10, "start": 2, "rule": "Rises by 1 when keeping a promise; drops by 1-2 if caught lying." },
      { "id": "exposure", "name": "Exposure", "min": 0, "max": 4, "start": 0, "forward": true, "rule": "Raised by check costs only; do not advance again after a failed check." },
      { "id": "tide", "name": "Tide", "stages": ["Warning", "Ebb", "Exposed", "Flood"], "start": 0, "world": true, "rule": "Advances as the sea recedes." },
      { "id": "culprit-lead", "name": "Suspect Count", "min": 0, "max": 3, "start": 0, "hidden": true, "rule": "Add 1 per forged shipping stamp found." }
    ]
  }
}
```

Key flags on `values[]` (integers only; for `stages[]`, `start` is a zero-based index):

- `health: true`: marks the single combat HP pool (must be visible with `min >= 0`, cannot combine with `person: true`).
- `forward: true`: prevents going backwards (useful for crisis clocks and irreversible progression).
- `world: true`: moves the value out of the pinned status bar into a dedicated **World values** card (cannot combine with `person: true`).
- `hidden: true`: hides the value from players and notices while remaining visible to narrator and bookkeeper.
- `rules[]`: read-only world laws/taboos (`{ id, name, text, category? }`), sent to the narrator once through `facts@1` and shown in a **World rules** panel card.
- `manualCorrection` (player setting, default `false`): unlocks `sheet@1/set` and inline controls for `world: true` values so players can fix a mistaken bookkeeper edit within declared bounds. Hidden values and active `activity@1` locks reject edits. Corrections run as normal undoable steps, can reverse `forward: true` values, and notify `changes@1` listeners.

## Per-person affinity (`person: true`)

Mark a numeric or staged value on `official.sheet` with `person: true` (cannot combine with `health: true` or `world: true`) to group every visible NPC under one **Affinity** panel card with progress bars and level badges.

```json
{
  "official.sheet": {
    "values": [
      {
        "id": "haruka",
        "name": "Haruka",
        "person": true,
        "start": 0,
        "min": -100,
        "max": 100,
        "rule": "Changes by 1-5 for routine interactions, up to 20 for turning points."
      },
      {
        "id": "mio",
        "name": "Mio Kamishiro",
        "person": true,
        "stages": ["Stranger", "Acquaintance", "Friend", "Close"],
        "start": 1,
        "rule": "Moves after a shared task, a kept promise, or a breach of trust."
      }
    ]
  }
}
```

- **Default six tiers**: numeric `person: true` entries without `levels[]` map across the range into six localized levels (`-100..100`: Hostile `-100..-60`, Cold `-59..-20`, Neutral `-19..19`, Friendly `20..59`, Close `60..84`, Devoted `85..100`).
- **Custom levels**: supply `levels: [{ "min": -100, "name": "..." }, ...]` in strictly ascending `min` order starting at or below `min`, ending at or below `max`, with unique names. Keep `min` thresholds identical across translations.
- **Derived `<id>.level` value**: numeric values with `person: true` or `levels[]` expose both `<id>` and `<id>.level` on `values@1` and `changes@1`, so plot conditions and check escalations can write `{ "haruka.level": ["Cold", "Hostile"] }`.
- **Affinity check penalties**: `official.sheet` provides `modifiers@1/forCheck`. When a check names a visible `person: true` NPC (or mentions them in `what`), Cold raises difficulty by 1 step and Hostile by 2 steps (up to `extreme`). Hidden affinity values never penalize or leak.

## Plot points, quests, stages & deadlines (`official.plot`)

Every entry in `official.plot.points[]` fires at most once. It can represent a visible quest, a main-line stage, a secret reveal, or a timed branch.

```json
{
  "official.plot": {
    "points": [
      { "id": "act-1", "stage": "Three-Stroke Warning", "about": "Choose your first lead." },
      { "id": "act-2", "stage": "Exposed Ruins", "about": "Gather proof before flood tide.", "after": ["act-1"], "if": { "tide": ["Exposed"] } },
      {
        "id": "deliver-lamp",
        "quest": "Lantern Run",
        "about": "Carry a cold-light lamp to the tower.",
        "giver": "Su Yao",
        "reward": "Signal Whistle",
        "goal": "Deliver the lamp before Day 2",
        "when": "The player hands the lamp to the keeper.",
        "deadline": {
          "if": { "day": { "min": 2 } },
          "label": "Before Day 2",
          "missed": "The fog closed in and the tower went dark."
        },
        "rewards": [{ "item": "Signal Whistle", "about": "Calls the ferry." }]
      },
      {
        "id": "ropes",
        "if": { "tide": ["Flood"], "trust": { "min": 3 } },
        "tell": "The ferryman cut the bridge ropes.",
        "cancels": ["deliver-lamp"]
      }
    ]
  }
}
```

Condition rules:

- `if`: every key must match live `values@1`. Stage arrays match any listed stage name; `{ min, max }` integer bounds are inclusive.
- `when` is a semantic condition. In `after@1`, `official.plot` checks player claims using separate `agent@1/judge` batches for public and hidden conditions. Each batch contains up to eight questions. `official.agent` can process two batches at once. Other providers run one at a time unless they explicitly support concurrency. Results take effect in batch order, with a fresh check that each point is still open. Omit `when` to fire automatically as soon as `if` and `after` hold.
- `after[]` / `cancels[]`: `after` requires all listed point IDs to be done; `cancels` removes unfinished listed points once this point fires.
- `quest` + `goal`: always appear together (omit both for secret points). Add optional `about`, `giver`, `reward`, and `deadline`.
- `stage`: reached stages appear in the **Main line (done/all)** card without revealing unreached stages. A stage point may omit both `when` and `if` to fire at start or right after `after`.
- `deadline`: `{ if, label?, missed? }`. Once `deadline.if` holds while the quest is still open, it flips to `missed` and passes `deadline.missed` to the narrator. Without `official.time`, time-based deadlines stay open.
- When a change during review would expire or automatically cancel a previously eligible goal with `when`, the plot plugin first asks the agent whether the story clearly shows completion before the cutoff. Uncertain timing cannot earn the reward. A later turn cannot revive a closed goal.
- `plot@1/search`: read-only query filtering visible quests by `status` (`all` / `open` / `done` / `missed`), `giver`, and keyword `query`. Hidden or locked points are never returned.

> To prevent spoilers, put a secret reveal strictly inside `tell`, omit `quest`/`goal`, use an innocuous `id`, and describe only observable evidence in `when`. Do not mention the secret even negatively ("do not reveal X") in lore, world prompts, or titles.

## Hidden events, choices, rewards & periodic planner

Points marked `hidden: true` (or omitting `quest`/`goal`) stay invisible until reached. Once unlocked, `tell` reaches the narrator, `rewards[]` settle, and `choices[]` appear in `view@1` (`ideas`, prefixed `[Hidden]`).

```json
{
  "official.plot": {
    "planner": { "enabled": true, "every": 5, "maxPlanned": 6 },
    "points": [
      {
        "id": "secret-drawer",
        "hidden": true,
        "if": { "trust": { "min": 5 } },
        "tell": "Su Yao glances toward a locked drawer.",
        "rewards": [{ "item": "Unlogged Lantern", "about": "Cold tide-stone lamp.", "count": 1 }],
        "exclusiveChoices": true,
        "choices": [
          {
            "id": "ask-register",
            "label": "Ask Su Yao privately about the duplicate register",
            "tell": "Su Yao slides a salt-stained copybook across the desk.",
            "if": { "tide": ["Ebb", "Exposed"] },
            "needsItem": "brass-key",
            "rewards": [{ "item": "Register Notes" }, { "value": "trust", "by": 1 }]
          }
        ]
      }
    ]
  }
}
```

- **`choices[]` & `plot@1/choose`**: each choice has a globally unique `id`, `label` (max 160 chars), optional `tell`, `if`, `needsItem` (id or name), and `rewards[]`. Choices on the same point are mutually exclusive by default (`exclusiveChoices: true`); set `false` to let each be claimed once independently. Blocked while an exclusive `activity@1` lock is active.
- **`rewards[]`**: `{ item, about?, count? }` (`items@1/gain`), `{ value, by }` (`sheet@1/change`), or `{ value, to }` (`sheet@1/move`). `cli/pack.ts check` validates `value` IDs against `official.sheet`; if `official.items` or `official.sheet` is disabled, rewards degrade cleanly.
- **Periodic planner (`planner`)**: off by default (`{ enabled: false, every: 5, maxPlanned: 6 }`, `every` and `maxPlanned` in `1..20`). When enabled, every `every` player turns `official.plot` asks `model@1` (`purpose: "plan"`) for up to 2 hidden `if`-gated events validated against live `values@1`, stored in isolated state so concurrent bookkeeper calls never conflict.

## World time & custom calendars (`official.time`)

Include `official.time` whenever a story tracks dates or parts of the day. With no settings, it starts on Day 1 with four localized parts (Morning, Afternoon, Evening, Night). For a custom calendar, configure `clock` directly or point to localized JSON files (`{"file":{"en":"time.en.json","zh":"time.zh.json"}}`):

```json
{
  "official.time": {
    "clock": {
      "era": "Campus year",
      "year": 1,
      "month": 4,
      "day": 8,
      "weekday": 0,
      "start": 0,
      "turnsPerPart": 1,
      "months": [
        { "name": "January", "days": 31 },
        { "name": "February", "days": 28 },
        { "name": "March", "days": 31 },
        { "name": "April", "days": 30 }
      ],
      "weekdays": ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"],
      "parts": ["Morning", "Midday", "After school", "Evening"],
      "rule": "Sleep or an explicit cut to the next day skips to Morning."
    }
  }
}
```

- **Automatic pacing**: advances one part every `turnsPerPart` (`1..20`, default `1`) player turns inside `after@1` (after plot evaluation when ordered `official.plot` → `official.time`). The bookkeeper can also call `time@1/skip` when the narrative explicitly sleeps or skips days.
- Use `time@1/skip({ parts: 3 })` for an exact number of clock parts, even across midnight. Supply `parts` alone, from 1 to 1000. A skip replaces the ordinary tick for that passage and resets the `turnsPerPart` count. The world defines the granularity. For a half-hour dose, a clock with 48 half-hour parts per day can express it as one part.
- **Reading time**: players and plugins read `time@1/now` (returns `{ day, part, days, elapsed, year?, month?, weekday?, era?, formatted, parts, rule? }`) or type `/time` in the CLI.
- **Exposed values**: `day`, `part`, `days` (whole days elapsed), `elapsed` (parts elapsed), plus `weekday`, `month`, and `year` when declared. All work directly in `official.plot` `if` and `deadline.if`.
- **Translations**: keep `months[].days`, `start`, `day`, `month`, `year`, and `weekday` identical across languages while translating `era`, `months[].name`, `weekdays`, `parts`, and `rule`.

For complete bilingual examples, inspect [`worlds/mistport/`](../../worlds/mistport/world.json) and [`worlds/haruka-academy/`](../../worlds/haruka-academy/world.json).
