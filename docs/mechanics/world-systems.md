# Items, Lore, Journal & Relations

This guide covers inventory and trading (`official.items`), the player-safe almanac and selective narrator lore (`official.lore`), durable core memories (`official.journal`), and the people/faction relationship graph (`official.relations`).

## Items, equipment, consumables & trading (`official.items`)

Simple worlds only need `start[]` items with `name`, optional `about`, and `count`. For RPG gear, consumables, and shops, add `currency`, `shop[]`, optional `shopPlaces[]`, and item metadata:

```json
{
  "official.items": {
    "currency": { "value": "gold", "name": "Gold" },
    "shopPlaces": ["harbor-market"],
    "start": [
      {
        "id": "blade",
        "name": "Short sword",
        "slot": "weapon",
        "equipped": true,
        "price": 6,
        "effects": { "damage": "1d6", "check": { "attribute": "might", "modifier": 2 } }
      },
      {
        "id": "potion",
        "name": "Healing draught",
        "count": 2,
        "price": 8,
        "effects": { "heal": "2d4+2" }
      },
      {
        "id": "pass-letter",
        "name": "Sealed Harbor Writ",
        "about": "Signed proof of passage.",
        "droppable": false
      }
    ],
    "shop": [
      {
        "id": "shield",
        "name": "Iron shield",
        "slot": "armor",
        "price": 15,
        "about": "Oak core with riveted iron rim.",
        "effects": { "armor": 2 }
      }
    ]
  }
}
```

- **Equipment (`equip` / `unequip`)**: items with `slot`, `equipped`, `equippable`, or `effects.damage` / `armor` / `check` can be equipped. Equipping into an occupied `slot` replaces the previous item. Combat and checks read equipped effects via `items@1/list` and `modifiers@1`.
- **Consumables** support `usable: true`, `effects.heal` (an integer or dice such as `2d4+2`), `effects.change` (sheet deltas), `effects.move` (sheet stages), and `effects.clears` (active watch ids targeting `"player"`). At full HP, the player can take a remedy for an active condition but cannot spend a healing-only item. A cure-only item stays in the bag if nothing matches. A refused effect rolls back the use, including consumption and healing.
- **Order matters.** When the player takes a remedy and then climbs, call `items@1/use` before `check@1/attempt` in the same passage. `items@1/lose` only removes inventory. Explicit `clears` take effect immediately without a model call. For other consumables, automatic review uses the actual consumption and the item id and name as evidence. Rest follows the same ordering. The check uses the clock after the action, before the ordinary end-of-turn tick.
- **Dropping (`drop`)**: drops non-currency items unless `"droppable": false` (key items also reject player `sell` and stay out of panel drop/sell selects, while narrative `items@1/lose` can still remove them).
- **Trading (`buy` / `sell`)**: `currency` binds either a sheet value (`{ value: "gold", name: "Gold" }`) or a bag item (`{ item: "coin", name: "Coins" }`). `shopPlaces[]` restricts shop display and player trading to matching scene `place` IDs. Unaffordable purchases and unpriced sales fail cleanly with zero partial mutation. All player item mutations are blocked during an exclusive `activity@1` lock.

## Almanac lore & selective triggering (`official.lore`)

`official.lore` serves both as a player-safe **Codex** (grouped into `person`, `place`, `item`, and `legend`) and as selective background injection for the narrator.

```json
{
  "official.lore": {
    "entries": [
      {
        "id": "pier",
        "name": "Lantern Pier",
        "category": "place",
        "keys": ["lower dock"],
        "secondaryKeys": ["ebb"],
        "caseSensitive": false,
        "priority": 10,
        "tags": ["harbor", "smugglers"],
        "rarity": "common",
        "about": "Timber dock jutting into the fog.",
        "text": "Smugglers use the lower hatch beneath Pier 3 at ebb tide.",
        "image": { "image": "pier.webp" }
      },
      {
        "id": "su-yao",
        "name": "Su Yao",
        "category": "person",
        "person": true,
        "about": "Night clerk at the Tide Guild.",
        "text": "Keeps duplicate cargo tallies.",
        "voice": "Soft-spoken, exact with dates, never answers a question directly.",
        "rules": ["Always counts coins twice."],
        "secrets": ["She forged the Tuesday harbor stamp."]
      },
      {
        "id": "crypt",
        "name": "Sunken Crypt",
        "category": "place",
        "hidden": true,
        "about": "A flooded vault beneath the pier.",
        "text": "Holds the original 1984 ledger."
      }
    ]
  }
}
```

Visibility and triggering rules:

- **Player-safe vs narrator-only**: `text`, `voice`, and `rules[]` never appear in `view@1`, `lore@1/search`, or `facts@1/check`. Character `secrets[]` never even enter `facts@1/tell`—only plugins such as `official.narrator-cast` and `official.actors` read them via `lore@1/profiles`.
- **Triggering order**: non-hidden entries fire on `always: true`, on matching `name` / `keys[]` (requiring at least one `secondaryKeys[]` match if set, respecting `caseSensitive`), or automatically when a `person` entry is present in `scene@1/current`. In-scene `person` entries sort ahead of off-scene matches, then by descending `priority`.
- **Hidden & discovery (`lore@1/learn`)**: `hidden: true` entries stay invisible and **never** auto-trigger until unlocked via `lore@1/learn` by the bookkeeper or another plugin. Dynamic discoveries accept a player-safe `about` summary; repeating a known name/alias appends facts without creating duplicates. For a preset person the bookkeeper can add facts under a listed name, but cannot add aliases. Record disputed names as attributed claims in the journal.
- **Search (`lore@1/search`)**: read-only category and keyword queries with zero history steps written.

## Core memory & structured blocks (`official.journal`)

The bookkeeper stores durable facts, clues, and promises via `journal@1/note` (`text` max `300` chars, optional `topic`: `"plot"`, `"people"`, `"world"`, or `"promise"`). Free notes are capped at **`12`** so the model curates rather than hoards.

Worlds can also declare up to **`12`** structured memory `blocks[]` (`{ id, name, hint? }`), which show up as dedicated Memory panel cards and prompt the bookkeeper with each section's current text or hint. Notes reach the narrator via `facts@1`, and the Memory panel stays hidden when empty.

```json
{
  "official.journal": {
    "blocks": [
      { "id": "clues", "name": "Verified Clues", "hint": "Concrete evidence tied to the harbor disappearance." },
      { "id": "debts", "name": "Debts & Favors", "hint": "Promises made to NPCs or factions." }
    ]
  }
}
```

## People & faction relationship graph (`official.relations`)

Track alliances, rivalries, and faction ties in `entities[]` and `relations[]`. Worlds with no visible entries hide the Relations tab.

```json
{
  "official.relations": {
    "entities": [
      { "id": "su-yao", "name": "Su Yao", "kind": "person", "aliases": ["Clerk"], "about": "Harbor clerk" },
      { "id": "guild", "name": "Tide Guild", "kind": "faction", "about": "Dockside merchants" },
      { "id": "fangs", "name": "Salt Fangs", "kind": "faction", "about": "Rival smugglers", "hidden": true }
    ],
    "relations": [
      { "from": "su-yao", "to": "guild", "label": "Clerk", "attitude": "ally", "mutual": true },
      { "from": "guild", "to": "fangs", "label": "Blood feud", "attitude": "hostile", "mutual": true, "note": "Pier arson", "hidden": true }
    ]
  }
}
```

- **Attitudes**: `"ally"`, `"friendly"`, `"neutral"`, `"tense"`, or `"hostile"`.
- **Mutual vs directional**: set `mutual: true` for two-way ties or `false` for one-way ties; opposite one-way ties between the same pair coexist cleanly. Reference sides by `id`, `name`, or `aliases[]`.
- **Live updates**: the bookkeeper calls `relations@1/set` and `relations@1/remove` to add entities, reveal hidden configured entries, update ties, or end them with a short story notice.
- **Secrecy & display**: `hidden: true` entities or edges never appear in the panel, SVG graph, `relations@1/list`, or `facts@1` until revealed. On the web, the Relations tab renders an interactive zoom/pan/focus SVG graph (circles for people, rounded rectangles for factions). Both `entities[]` and `relations[]` support mid-game growth (`grows: true`).
