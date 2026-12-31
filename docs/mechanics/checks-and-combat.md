# Checks, Combat & Attributes

This guide covers character creation (`official.character`), lightweight player persona (`official.persona`), dice checks and failure clocks (`official.checks`), and both combat plugins (`official.combat` and `official.combat-dnd`).

## Character creation, profiles & point buy (`official.character`)

Add `official.character` and set `"first": "official.character"` in `world.json` to run setup before the narrator takes the baton. It accepts four optional sections:

- `questions[]`: sequential multiple-choice setup questions. Each option has a globally unique `id`, `name`, optional `about` (player + check judge), `tell` (narrator only), and `items[]` (granted via `items@1/gain`).
- `profile`: structured character card with `fields[]` (`1..6` entries: `{ id, label, placeholder?, default?, options? }`, default field IDs `name`, `look`, `note`) and `presets[]` (up to `4` quick-fill presets `{ label, fields }`).
- `attributes[]`: starting stats exposed via `values@1`, `character@1/attributes`, and `modifiers@1/forCheck`.
- `pointBuy`: `{ budget, costs?, exact }` (`budget` `0..500`, max `40` attributes). Emits a one-shot `type: "form"` focus block after questions (`character@1/adjust`, `character@1/allocate`). Omit `costs` for 1-for-1 spending, or pass cumulative costs for `base + i` (e.g. D&D 5e `[0, 1, 2, 3, 4, 5, 7, 9]`).

```json
{
  "official.character": {
    "profile": {
      "fields": [
        { "id": "name", "label": "Name", "placeholder": "Tamsin Reid" },
        { "id": "role", "label": "Calling", "options": ["Watchman", "Scribe", "Sapper"], "default": "Watchman" }
      ],
      "presets": [
        { "label": "Veteran Watchman", "fields": { "name": "Tamsin", "role": "Watchman" } }
      ]
    },
    "attributes": [
      { "id": "might", "name": "Might", "about": "Lifting, forcing doors", "base": 8, "min": 8, "max": 15, "formula": "score" },
      { "id": "wits", "name": "Wits", "about": "Spotting clues, traps", "base": 8, "min": 8, "max": 15, "formula": "score", "kinds": ["search"] }
    ],
    "pointBuy": { "budget": 10, "costs": [0, 1, 2, 3, 4, 5, 7, 9], "exact": true }
  }
}
```

How `formula` computes `d20` modifiers:

- `"score"` (default): `floor((v - 10) / 2)`
- `"value"`: `v`
- `"range"`: `round(((v - min) / (max - min)) * 10)`

Under `percentile` and `pool`, the attribute score directly sets the base skill target or pool dice count.

> For worlds **without** `official.character`, `official.persona` auto-enables when the player configures `name` (max 80 chars) and `text` (max 600 chars) in **Settings → Plugins** (or via `--persona-name` / `--persona` in the CLI). When `official.character` is active, `official.persona` stays quiet so both never conflict.

## Check rule systems (`official.checks`)

Without `system`, `official.checks` defaults to `1d20` roll-over against `7 / 11 / 15 / 19` (`easy` / `normal` / `hard` / `extreme`) with `partial: 3` and `edge: true`. Customize `system` for three built-in families:

| `system.kind` | Rule | Defaults & key fields |
| --- | --- | --- |
| `"d20"` | Roll over (`NdS[khK\|klK][+/-B]`) | `dice: "1d20"`, `targets: { easy: 7, normal: 11, hard: 15, extreme: 19 }`, `edge: true`, `partial: 0`, optional `critical: { success?, failure? }` (natural kept dice) |
| `"percentile"` | Roll under | `dice: "1d100"`, `base: 50`, `targets` as fixed ints or `{ percent, shift }` scaled from `base`, `edge: true` (adv takes lower, disadv takes higher), `partial: 0`, optional `critical` |
| `"pool"` | Count dice ≥ `success` | `dice: 3`, `sides: 10`, `success: 8`, `targets: { easy: 1, normal: 2, hard: 3, extreme: 4 }`, `edge: "dice" \| "reroll" \| "off"`, `partial: 0`, optional `critical` (`success` hits / `failure` ones on 0 hits) |

```json
{
  "official.checks": {
    "system": {
      "kind": "percentile",
      "base": 60,
      "targets": { "easy": { "percent": 150 }, "normal": { "percent": 100 }, "hard": { "percent": 50 }, "extreme": { "percent": 20 } },
      "partial": 10,
      "critical": { "success": 5, "failure": 96 }
    }
  }
}
```

### Dice utility and check log

- **CLI stateless roll**: `/roll <expr> [label]` (alias `/r`) calls `check@1/roll` without changing game state, facts, or undo history.
- **Check log panel**: narrative checks (`check@1/attempt`) append to a read-only log showing the latest `12` receipts, active `harder` penalties, and rule summary. Simple worlds with no custom settings hide the Checks tab until a roll occurs.

## Failure costs, crisis clocks & difficulty escalation

Build crisis clocks without writing code: define a `forward: true` number on `official.sheet` (e.g. `exposure`, `0..4`), put its full-clock consequence in `official.plot.points` (`if: { exposure: { min: 4 } }`), and wire `kinds[]`, `costs[]`, and `harder[]` in `official.checks`.

```json
{
  "official.checks": {
    "kinds": [
      { "id": "stamina", "label": "Stamina", "about": "Enduring cold, wading, forcing doors" },
      { "id": "wayfinding", "label": "Wayfinding", "about": "Finding a route in the dark" }
    ],
    "costs": [
      { "id": "crit-loss", "outcome": "critical-failure", "text": "Your lantern shatters.", "item": "item-1" },
      { "id": "torch-lost", "kind": "wayfinding", "difficulty": "hard", "text": "Your torch slips into the black water.", "item": "item-1" },
      { "id": "soaked", "kind": "stamina", "text": "Cold water gets inside your clothes.", "value": "exposure", "by": 1 },
      { "id": "car-hears-it", "text": "Word spreads through the carriage.", "value": "panic", "by": 1 }
    ],
    "harder": [
      { "id": "cold", "if": { "exposure": { "min": 4 } }, "kinds": ["stamina"], "reason": "Cold and wet", "steps": 1 }
    ]
  }
}
```

- **Specificity & fallback**: a failed check pays at most one cost, matching most specific first (`kind` → `difficulty` → `outcome` → list order). Costs without `outcome` match both `failure` and `critical-failure`; `cost` (partial success) pays nothing unless explicitly listed with `"outcome": "cost"`. Already-lost items or maxed clocks are skipped in favor of the next matching cost.
- **Paid costs** travel with the check result. The event carries the story text in `cost` and the applied item count, numeric delta or destination stage in `costApplied`. Record a separate later transfer only once, even when it involves the same item.
- **Target types**: `{ value, by }` (default `by: 1`, non-zero), `{ value, to }` (stage move), or `{ item, count }` (default `1`, matching `items@1/lose` IDs like `item-1`). Note in the sheet `rule` that the bookkeeper should not double-charge clock ticks already settled by checks.
- **Escalation (`harder[]`)**: reuses `official.plot`'s `if` syntax. Active rules raise matching `kinds` (or all checks when `kinds` is empty) by `1..3` steps (capped at `extreme`), show `reason` on the roll card, and report it to the narrator once while active. All three lists support mid-game growth (`grows: true`).

## Simple combat vs D&D tactical combat

Both plugins implement `combat@1`, so worlds pick one (never both):

| Feature | `official.combat` | `official.combat-dnd` |
| --- | --- | --- |
| Best for | Quick single-enemy duels with no stats | Multi-enemy tactical RPG encounters |
| Settings | *(none)* | `foes[]`, `attackAttrs[]`, `armorAttr`, `restAttr`, `parleyAttr`, `hitDie`, `hitDice`, `proficiency`, `downed`, `shortRestParts`, `restPlaces[]` |
| Mechanics | Enemy HP & basic player actions | Initiative, AC, weapon damage dice, saving throws, 4 conditions (`prone`, `poisoned`, `frightened`, `stunned`), morale fleeing, parley (`encounter@1/parley`), short/long rests (`encounter@1/rest`) |

```json
{
  "official.combat-dnd": {
    "attackAttrs": ["might", "agility"],
    "armorAttr": "agility",
    "restAttr": "endurance",
    "parleyAttr": "presence",
    "hitDie": "1d8",
    "hitDice": 2,
    "proficiency": 2,
    "shortRestParts": 1,
    "restPlaces": ["inn", "camp"],
    "downed": "You collapse and wake later with your torch cold.",
    "foes": [
      {
        "id": "bog-hound",
        "name": "Bog hound",
        "about": "Starved swamp hound.",
        "hp": 9, "ac": 12, "attack": 4, "damage": "1d6+2",
        "morale": 3, "initiative": 2, "parley": true,
        "onHit": { "condition": "prone", "save": "might", "dc": 11 }
      }
    ]
  }
}
```

- **Derived combat stats**: player AC = `10 + armorAttr mod + best equipped armor` (from `official.items`), attack bonus = `best attackAttrs mod + proficiency`, weapon dice = best usable equipped `effects.damage` (or `1d4` unarmed). Missing `official.character` or `official.items` degrades cleanly.
- **Preset foes** keep their authored combat stats when a model starts a fight. The encounter may still set initiative. Plugins can supply explicit stat overrides. Numbered labels distinguish identical targets.
- **Conditions & crits**: `prone` grants foes advantage until you stand up; `poisoned` / `frightened` impose disadvantage on your attacks; `stunned` skips one action. Natural 20 doubles weapon dice, natural 1 always misses, and **Defend** imposes disadvantage on foe attacks.
- **Morale & parley**: living foes with `morale` flee at or below that HP. When any standing foe allows `parley: true`, `encounter@1/parley` resolves in initiative order against DC 12 (DC 10 once any foe is wounded or down).
- **Attack rulings.** With `official.agent` and relevant watches, the encounter checks each foe and equipped weapon. A blocked weapon remains equipped. If the model is offline or uncertain, the affected target or weapon stays pending and unavailable. Automatic attacks use the best confirmed weapon and never fall back to unarmed damage just because a ruling is missing. Use `encounter@1/reassess` to retry only pending decisions without rolling dice or spending a round. Defending and fleeing remain available.
- **Rest.** Players and the bookkeeper can call `encounter@1/rest` outside combat when there is something to recover. A short rest spends one hit die (`hitDie` plus the `restAttr` modifier), clears lingering fear and advances `shortRestParts` (0 to 4) if configured. A long rest restores full HP and half the maximum hit dice (at least one), clears fear and advances one day with `official.time`. `restPlaces` restricts player-initiated long rests. The bookkeeper can grant a narrative camp rest elsewhere.

### Poison and antidotes

The default `poison: "standard"` uses the existing two-round combat rule for new poison. Poison still active at the end of combat can linger until a cure or long rest. For poison that must persist from the first failed save, enable `official.watch` and set `poison` in `settings` as follows.

```json
{
  "official.combat-dnd": { "poison": "untilCured" },
  "official.items": {
    "start": [
      { "id": "antidote", "name": "Antidote", "effects": { "clears": ["combat-poisoned"] } }
    ]
  }
}
```

With `untilCured`, only an explicit cure ends the poison. With `untilLongRest`, a long rest also works. Both modes publish a gameplay-managed `combat-poisoned` watch on a failed `onHit` poison save. It survives fleeing, saving, re-entering combat and disabling the combat plugin. The narrator and `official.checks` read the same record. Attack disadvantage is automatic. For noncombat checks, `official.agent` judges whether poison matters when the check system supports advantage and disadvantage. A narrated claim of recovery cannot clear this record.

## Deep dive: modifier, watch & lock composition

Three contracts coordinate checks and combat without coupling plugins together:

- **`modifiers@1/forCheck`**: aggregates bonuses from `official.character` (attribute scores), `official.items` (equipped `effects.check`), and `official.sheet` (low-affinity difficulty shifts).
- At `takeOver`, `combat-dnd` calls `watch@1/list({ scope: "player", extra: foeNames })` and uses `agent@1` rulings to restrict attack targets and the optional `weapon` in `combat@1/attack`. Relevant `signals@1/changed` events invalidate these rulings. `official.checks` also queries scoped watches on `check@1/attempt` when `edge` is enabled.
- **`activity@1`**: active character setup, multi-opening selection, and combat hold an exclusive lock that blocks side actions like `items@1/buy`, `items@1/drop`, `plot@1/choose`, and `sheet@1/set` until finished.

See [`worlds/lantern-barrow/`](../../worlds/lantern-barrow/world.json) and [`worlds/last-train/`](../../worlds/last-train/world.json) for complete working examples.
