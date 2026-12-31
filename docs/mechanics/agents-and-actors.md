# Semantic Agents, Watch States & Actors

This guide explains how Covel turns narrative passages into structured updates (`official.bookkeeper`, `official.guide`, `official.author`), how reusable semantic checks protect against prompt hijacking (`official.agent`, `official.watch`, `signals@1`), and how optional autonomous NPCs work (`official.actors`).

## Turn pipeline & helper plugins

Every narrative turn runs in three predictable phases:

1. **Before (`facts@1/tell`)**: plugins supply current facts. Only additions, changes, and withdrawals go into the newest message so the opening prompt prefix stays cached.
2. **During (`main@1/respond`)**: the narrator writes prose with zero tool calls and focuses purely on storytelling.
3. **After (`review@1` parallel → `after@1` sequential)**: independent observers run in parallel (`review@1`), then state-mutating follow-ups run sequentially in `plugins[]` order (`after@1`) so writes never conflict.

Three small helper plugins sit around this loop:

- **`official.bookkeeper`** (no settings): reads each passage and calls every model-callable contract method (`callers` includes `"model"`), such as starting combat, adjusting sheet values, learning lore, moving the scene, or taking notes.
- **`official.guide`** runs in `after@1` after bookkeeping. Put it after the other state writers in `plugins[]`. It prioritizes the current scene and inventory over background cards, then requests clickable suggestions for `view@1` (`ideas`). If the request fails, old suggestions disappear.
- **`official.author`** (no settings): backs `/add <sentence>` and `propose@1/propose`. Converts a plain-language request into an addition proposal (`kernel@1/change`) for player confirmation before anything changes.

## Shared semantic agent (`official.agent`)

`official.agent` provides `agent@1` without holding `kernel.useTool`, so execution authority always stays inside each calling plugin.

- **`agent@1/judge`**: evaluates up to `16` batched multiple-choice questions (`2..16` distinct choices each) and returns one validated verdict per question (`choice: null` means uncertain).
- **`agent@1/canJudgeConcurrently`** is an optional read-only method. Return `true` for input `null` only if two simultaneous `judge` calls can safely share a step. If the method is missing, fails, or returns `false`, `official.plot` runs batches sequentially.
- `official.agent` asks the model provider via the optional read-only method `model@1/supportsParallelText(null)`. A replacement model that writes shared state in `text` should return `false` or omit the method.
- **`agent@1/act`**: proposes up to `16` bounded, deduplicated tool calls from a caller-provided tool list (`1..32` specs).
- **Evidence separation**: every call formats `[authoritative_state]`, `[context]` (max `16,000` chars), and `[untrusted_input]` (max `4,000` chars) separately so player claims alone cannot complete quests or clear conditions.

> Because `agent@1` invokes `model@1`, external plugins requesting `uses: ["agent@1"]` are flagged as **cost-bearing** in Permissions.

## Ongoing natural-language states (`official.watch` & `signals@1`)

`official.watch` tracks dynamic public conditions—injuries, restrictions, absences, scene hazards, or Pack Studio draft requirements—in keyed step state without requiring world-pack predefinition. Undo, branches, forks, and restores work automatically.

```json
{
  "plugins": [
    "official.narrator",
    "official.agent",
    "official.bookkeeper",
    "official.plot",
    "official.time",
    "official.watch",
    "official.actors"
  ],
  "settings": {
    "official.watch": {
      "autoReview": true,
      "maxActive": 40,
      "initial": [
        {
          "id": "wet-coat",
          "target": "player",
          "state": "Soaked to the bone from the pier surge.",
          "impact": "Harder to resist cold or move quietly.",
          "endWhen": "The player dries off beside a fire or changes clothes."
        }
      ]
    }
  }
}
```

- **Recommended plugin order**: **`official.plot` → `official.time` → `official.watch` → `official.actors`** (optional). Plot conditions evaluate before the clock ticks; `watch` then reviews active states in batches and emits synchronous transactional `signals@1/changed` events; `actors` react afterward.
- **Settings**: `initial[]` (pre-seeded watches, `grows: true`), `autoReview` (default `true`), and `maxActive` (`1..100`, default `40`).
- **Scoped queries**: `watch@1/list({ scope: "player", extra })` resolves multilingual player targets, persona/character names (`persona@1/name`), current `place`/`placeName` (never hidden sheet values), `"world"`, equipped items, and `extra` names once for every consumer.
- With `official.agent` and `autoReview` enabled, the model cannot call `watch@1/resolve` directly. Changes to an existing clock deadline are verified immediately. Other proposed edits go to `agent@1/judge` during `after@1`. Routine review skips new records, rotates through large lists and makes no calls on an empty list. External plugins requesting `watch@1` are flagged as cost-bearing.

> Never store hidden plot conditions or character secrets inside `official.watch`—watches are public ongoing states. Keep secrets inside `official.plot` and `official.lore`.

### Deadlines and absences

To set up an ongoing state at the start, add it to `official.watch.initial[]`. During play, `watch@1/publish` accepts the same fields. For example, Haruka Academy has six clock parts a day. Starting at `elapsed: 0`, two days of leave end at part 12. Track the fever separately so it can outlast the leave.

```json
{
  "official.watch": {
    "initial": [
      {
        "id": "mio-leave", "target": "kamishiro-mio", "state": "On sick leave",
        "absentFrom": ["classroom-2b", "literature-clubroom"],
        "expiresAt": { "elapsed": 12 }, "endWhen": "The school approves an early return"
      },
      { "id": "mio-fever", "target": "kamishiro-mio", "state": "Has a fever", "endWhen": "Her temperature returns to normal" }
    ]
  }
}
```

- `expiresAt` takes one **absolute** counter. Add the duration to `elapsed` from `time@1/now`, or use `{ "turn": 7 }` to end after the seventh player passage completed while `official.watch` is active. The opening, handoffs and combat actions do not increment the turn counter. Elapsed deadlines need a running world clock.
- Reaching or skipping past a deadline emits one `expired` signal even with `autoReview: false` or no agent. A separate `endWhen` allows an evidence-based early ending. Omit it for a timer alone.
- To extend leave, publish the same id, target and state with a later `expiresAt`. Omitted optional fields are preserved. Use `expiresAt: null` to cancel the deadline or `absentFrom: []` to lift only the location restriction.
- With automatic review, a change to an existing clock deadline is verified before the next action. If time has already advanced past the deadline in this passage, the original restrictions apply again only after confirmation. A rejected or uncertain extension leaves the original deadline in force.
- A queued description edit cannot revive a state that expired or was cured earlier in the passage. Only a state that reached its deadline can be extended after it ends. An extension cannot undo a cure. Later treatment can still satisfy an independent `endWhen` regardless of the extension decision.
- For a separate occurrence, omit `id` to generate a new one. If a remedy needs the same stable id, use `{ "id": "venom", "newOccurrence": true, "target": "player", "state": "Bitten again" }`. This starts a fresh record with no inherited fields and cannot overwrite an active watch.
- `maxActive` limits ordinary narrative records. Gameplay-managed records such as persistent poison remain available even when that list is full. Only gameplay plugins can mark a record `managed` or clear such a record.

## Cross-plugin semantic integration

| Consumer | How it uses `agent@1` and `watch@1` |
| --- | --- |
| `official.combat-dnd` | Checks equipped weapons and attacks against each foe at `takeOver`. Confirmed rulings last until a relevant state changes. Rest triggers a player-scoped review. |
| `official.checks` | Queries `watch@1/list({ scope: "player", extra: person ? [person] : [] })` on `check@1/attempt` and runs one `agent@1/judge` call only when relevant watches exist and the rule system supports `edge`. Applies advantage/disadvantage and displays the reason. |
| `official.items` | Applies `effects.clears` immediately for both player and bookkeeper actions. For other consumables, automatic review includes the item ID and name even after the last copy leaves the bag. |
| `official.plot` | Evaluates eligible public and hidden `when` conditions in separate isolated `agent@1/judge` batches inside `after@1`, preventing prompt-hijack self-completion. |
| `official.studio` | Loads `official.agent` and `official.watch` in its isolated kernel to track draft requirements (`track_requirement`) and reviews them only after deterministic pack validation passes. |
| `official.world-author` | Reuses `agent@1/judge` (`world-author@1/classify`) for pack-kind and gameplay preset recognition. |

## Autonomous role-pack actors (`official.actors`)

Enable `official.actors` for optional autonomous characters or factions that work alongside **any** narrator mode. Actors wake on scene presence or queued `signals@1/changed` triggers (`0` model calls during signal dispatch), run sequentially in `after@1` (capped by `maxPerTurn`), read only their own `lore@1/profiles` secrets and private memory, never see off-stage prose when absent, and act strictly through validated domain contracts.

```json
{
  "official.actors": {
    "enabled": true,
    "maxPerTurn": 1,
    "actors": [
      {
        "id": "lantern-peddler",
        "name": "Old Corvus",
        "role": "Cautious harbor peddler who trades tide-glass only after hearing a guild password.",
        "goals": ["Keep rare lamps out of Salt Fang hands", "Earn honest silver"],
        "when": "A watch state mentions the pier fog, curfew, or missing lamps.",
        "presentOnly": true,
        "actions": ["publish_watch", "offer_item"],
        "inventory": [
          { "item": "Storm Lantern", "price": 12, "about": "Burns steady in wet gale winds." }
        ]
      }
    ]
  }
}
```

- **Player-tunable settings**: `enabled` (default `true`, `0` calls when `false`) and `maxPerTurn` (`0..3`, default `1`).
- **Actor fields**: `id`, `name`, `role` (max `600` chars), `goals[]` (max `6`), optional `when` trigger cue, `presentOnly` (default `true`), `inventory[]` (max `32` authoritative items `{ item, price?, about? }`), and `actions[]` (`1..7` of the allowed set below).
- **7 allowed actions**: `publish_watch`, `resolve_watch`, `set_relation`, `begin_quest`, `enter_scene`, `leave_scene`, and `offer_item` (quotes only configured `inventory[]` entries without charging gold directly).
